/* Admin user-management contract tests — RBAC, CRUD, self-lockout /
 * last-admin guards, and instant revocation for disabled users.
 *
 * Run with the mysql2 mock preload (no database, no network):
 *   NODE_OPTIONS="--import ./tests/mysql2-mock-preload.mjs" \
 *     npx tsx tests/admin-users.test.ts
 *
 * Rows are injected through globalThis.__MOCK_DB (see
 * tests/mocks/mysql2-promise.mjs). */
import assert from "node:assert/strict";
import { createHash } from "crypto";
import { NextRequest } from "next/server";
import { GET as listUsers, POST as createUser } from "../src/app/api/admin/users/route";
import { PATCH as updateUser } from "../src/app/api/admin/users/[id]/route";
import { POST as resetPassword } from "../src/app/api/admin/users/[id]/reset-password/route";
import { POST as login } from "../src/app/api/auth/login/route";
import { hashPassword, verifyPassword } from "../src/lib/auth/consultant-session";
import { requireUser, requireAdmin } from "../src/lib/auth/rbac";

let pass = 0, fail = 0;
function ok(name: string) { pass++; console.log(`PASS  ${name}`); }
function bad(name: string, e: any) { fail++; console.log(`FAIL  ${name}: ${e?.message ?? e}`); }
async function check(name: string, fn: () => void | Promise<void>) {
  try { await fn(); ok(name); } catch (e) { bad(name, e); }
}

// ---------- fixtures ----------

const now = Date.now();
const ADMIN_ID = "admin-1";
const COUNSELOR_ID = "cons-1";
const TARGET_ID = "user-1";

function row(over: any = {}) {
  return {
    id: over.id || "row-x",
    email: "user@dvivid.test",
    password_hash: hashPassword("correct horse"),
    name: "Portal User",
    role: "CONSULTANT",
    organization_id: null,
    is_active: 1,
    created_at: new Date(now),
    updated_at: new Date(now),
    ...over,
  };
}

function seedDb() {
  globalThis.__MOCK_DB = {
    consultants: {
      [ADMIN_ID]: row({ id: ADMIN_ID, email: "admin@dvivid.test", name: "Site Admin", role: "ADMIN" }),
      [COUNSELOR_ID]: row({ id: COUNSELOR_ID, email: "counselor@dvivid.test", name: "Kai Counselor" }),
      [TARGET_ID]: row({ id: TARGET_ID, email: "target@dvivid.test", name: "Target User" }),
    },
    sessionRows: {},
  };
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
function addSession(token: string, consultant: any, over: any = {}) {
  (globalThis.__MOCK_DB as any).sessionRows[tokenHash(token)] = {
    session_id: `sess-${token.slice(0, 8)}`,
    expires_at: new Date(now + 3600_000),
    consultant_id: consultant.id,
    email: consultant.email,
    name: consultant.name,
    role: consultant.role,
    organization_id: consultant.organization_id ?? null,
    is_active: consultant.is_active,
    ...over,
  };
}

const adminToken = "1".repeat(64);
const counselorToken = "2".repeat(64);
const targetToken = "3".repeat(64);

const BASE = "http://localhost";
function req(path: string, init: RequestInit = {}): NextRequest {
  return new NextRequest(`${BASE}${path}`, init);
}
function withCookie(init: RequestInit, token: string): RequestInit {
  return { ...init, headers: { ...(init.headers || {}), cookie: `dvivid_session=${token}` } };
}
const json = (body: any): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});
const patch = (body: any): RequestInit => ({ ...json(body), method: "PATCH" });
const params = (id: string) => ({ params: { id } });

const store = () => globalThis.__MOCK_DB as any;

// ---------- tests ----------

async function main() {
  seedDb();
  const admin = store().consultants[ADMIN_ID];
  const counselor = store().consultants[COUNSELOR_ID];
  const target = store().consultants[TARGET_ID];
  addSession(adminToken, admin);
  addSession(counselorToken, counselor);
  addSession(targetToken, target);

  // ===== RBAC gates =====

  await check("GET /api/admin/users without session → 401", async () => {
    const res = await listUsers(req("/api/admin/users"));
    assert.equal(res.status, 401);
  });

  await check("GET /api/admin/users as CONSULTANT → 403", async () => {
    const res = await listUsers(req("/api/admin/users", withCookie({}, counselorToken)));
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.code, "FORBIDDEN");
  });

  await check("POST /api/admin/users as CONSULTANT → 403", async () => {
    const res = await createUser(req("/api/admin/users",
      withCookie(json({ name: "New", email: "n@dvivid.test", password: "longenough1" }), counselorToken)));
    assert.equal(res.status, 403);
  });

  await check("PATCH /api/admin/users/[id] as CONSULTANT → 403", async () => {
    const res = await updateUser(
      req(`/api/admin/users/${TARGET_ID}`, withCookie(patch({ name: "Hacked" }), counselorToken)),
      params(TARGET_ID));
    assert.equal(res.status, 403);
  });

  await check("POST reset-password as CONSULTANT → 403", async () => {
    const res = await resetPassword(
      req(`/api/admin/users/${TARGET_ID}/reset-password`, withCookie(json({ password: "longenough1" }), counselorToken)),
      params(TARGET_ID));
    assert.equal(res.status, 403);
  });

  // ===== List =====

  await check("GET as ADMIN → 200 with safe DTOs (no password_hash) + no-store", async () => {
    const res = await listUsers(req("/api/admin/users", withCookie({}, adminToken)));
    assert.equal(res.status, 200);
    assert.match(res.headers.get("cache-control") || "", /no-store/);
    const body = await res.json();
    assert.equal(body.users.length, 3);
    assert.equal(body.total, 3);
    assert.equal(body.active, 3);
    const u = body.users[0];
    for (const key of ["id", "name", "email", "role", "isActive", "createdAt", "updatedAt"]) {
      assert.ok(key in u, `DTO missing ${key}`);
    }
    assert.ok(!JSON.stringify(body).includes("password_hash"));
    assert.ok(!JSON.stringify(body).includes("scrypt:"));
  });

  await check("GET ?q= filters by name/email", async () => {
    const res = await listUsers(req("/api/admin/users?q=counselor", withCookie({}, adminToken)));
    const body = await res.json();
    assert.equal(body.users.length, 1);
    assert.equal(body.users[0].email, "counselor@dvivid.test");
    assert.equal(body.total, 3); // totals are portal-wide, not filtered
  });

  // ===== Create =====

  await check("POST as ADMIN creates user — hashed password, safe DTO, 201", async () => {
    const res = await createUser(req("/api/admin/users",
      withCookie(json({ name: "  New Counselor ", email: "NEW@dvivid.test", role: "CONSULTANT", password: "sup3rsecret" }), adminToken)));
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.user.email, "new@dvivid.test"); // lowercased
    assert.equal(body.user.name, "New Counselor");    // trimmed
    assert.equal(body.user.isActive, true);
    assert.ok(!("passwordHash" in body.user) && !("password_hash" in body.user));
    const stored = store().consultants[body.user.id];
    assert.ok(stored.password_hash.startsWith("scrypt:"));
    assert.ok(verifyPassword("sup3rsecret", stored.password_hash));
  });

  await check("POST duplicate email → 409 (case-insensitive)", async () => {
    const res = await createUser(req("/api/admin/users",
      withCookie(json({ name: "Dup", email: "Admin@Dvivid.test", password: "longenough1" }), adminToken)));
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.code, "EMAIL_TAKEN");
  });

  await check("POST invalid email → 400", async () => {
    const res = await createUser(req("/api/admin/users",
      withCookie(json({ name: "Bad", email: "not-an-email", password: "longenough1" }), adminToken)));
    assert.equal(res.status, 400);
  });

  await check("POST short password → 400", async () => {
    const res = await createUser(req("/api/admin/users",
      withCookie(json({ name: "Short", email: "s@dvivid.test", password: "1234567" }), adminToken)));
    assert.equal(res.status, 400);
  });

  await check("POST missing name → 400", async () => {
    const res = await createUser(req("/api/admin/users",
      withCookie(json({ email: "nn@dvivid.test", password: "longenough1" }), adminToken)));
    assert.equal(res.status, 400);
  });

  // ===== Update =====

  await check("PATCH another user's name + role → 200", async () => {
    const res = await updateUser(
      req(`/api/admin/users/${TARGET_ID}`, withCookie(patch({ name: "Renamed", role: "ADMIN" }), adminToken)),
      params(TARGET_ID));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.user.name, "Renamed");
    assert.equal(body.user.role, "ADMIN");
    // restore for later tests
    await updateUser(
      req(`/api/admin/users/${TARGET_ID}`, withCookie(patch({ role: "CONSULTANT" }), adminToken)),
      params(TARGET_ID));
  });

  await check("PATCH missing user → 404", async () => {
    const res = await updateUser(
      req("/api/admin/users/nope", withCookie(patch({ name: "X" }), adminToken)),
      params("nope"));
    assert.equal(res.status, 404);
  });

  await check("PATCH self-disable → 400 SELF_LOCKOUT", async () => {
    const res = await updateUser(
      req(`/api/admin/users/${ADMIN_ID}`, withCookie(patch({ isActive: false }), adminToken)),
      params(ADMIN_ID));
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.code, "SELF_LOCKOUT");
  });

  await check("PATCH self-demotion → 400 SELF_DEMOTION", async () => {
    const res = await updateUser(
      req(`/api/admin/users/${ADMIN_ID}`, withCookie(patch({ role: "CONSULTANT" }), adminToken)),
      params(ADMIN_ID));
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.code, "SELF_DEMOTION");
  });

  await check("PATCH demote second-to-last admin allowed (actor remains)", async () => {
    // admin-1 (actor) demotes a second admin — actor stays active admin.
    store().consultants[TARGET_ID].role = "ADMIN";
    const res = await updateUser(
      req(`/api/admin/users/${TARGET_ID}`, withCookie(patch({ role: "CONSULTANT" }), adminToken)),
      params(TARGET_ID));
    assert.equal(res.status, 200);
  });

  await check("PATCH disable user → 200 + sessions invalidated immediately", async () => {
    const before = Object.keys(store().sessionRows).length;
    assert.ok(store().sessionRows[tokenHash(targetToken)], "target session must exist pre-disable");
    const res = await updateUser(
      req(`/api/admin/users/${TARGET_ID}`, withCookie(patch({ isActive: false }), adminToken)),
      params(TARGET_ID));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.user.isActive, false);
    assert.ok(!store().sessionRows[tokenHash(targetToken)], "target session must be deleted");
    assert.ok(Object.keys(store().sessionRows).length < before);
  });

  await check("PATCH re-enable user → 200", async () => {
    const res = await updateUser(
      req(`/api/admin/users/${TARGET_ID}`, withCookie(patch({ isActive: true }), adminToken)),
      params(TARGET_ID));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.user.isActive, true);
  });

  // ===== Reset password =====

  await check("POST reset-password → 200, new hash verifies, sessions dropped", async () => {
    addSession(targetToken, store().consultants[TARGET_ID]); // give them a live session
    const res = await resetPassword(
      req(`/api/admin/users/${TARGET_ID}/reset-password`, withCookie(json({ password: "brandNewPass9" }), adminToken)),
      params(TARGET_ID));
    assert.equal(res.status, 200);
    assert.ok(verifyPassword("brandNewPass9", store().consultants[TARGET_ID].password_hash));
    assert.ok(!store().sessionRows[tokenHash(targetToken)], "sessions must be invalidated");
  });

  await check("POST reset-password short password → 400", async () => {
    const res = await resetPassword(
      req(`/api/admin/users/${TARGET_ID}/reset-password`, withCookie(json({ password: "short" }), adminToken)),
      params(TARGET_ID));
    assert.equal(res.status, 400);
  });

  await check("POST reset-password missing user → 404", async () => {
    const res = await resetPassword(
      req("/api/admin/users/nope/reset-password", withCookie(json({ password: "longenough1" }), adminToken)),
      params("nope"));
    assert.equal(res.status, 404);
  });

  // ===== Disabled-user blocking (login + live session) =====

  await check("login with disabled account → 403 ACCOUNT_DISABLED", async () => {
    store().consultants[COUNSELOR_ID].is_active = 0;
    const res = await login(req("/api/auth/login",
      json({ email: "counselor@dvivid.test", password: "correct horse" })));
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.code, "ACCOUNT_DISABLED");
    assert.match(body.error, /disabled.*administrator/i);
    store().consultants[COUNSELOR_ID].is_active = 1;
  });

  await check("disabled user's existing session → 401 on next request (instant revocation)", async () => {
    // counselorToken session exists; flip is_active in DB → next
    // requireUser() must fail without waiting for cookie expiry.
    store().consultants[COUNSELOR_ID].is_active = 0;
    store().sessionRows[tokenHash(counselorToken)].is_active = 0; // JOIN row mirrors DB
    let threw: any = null;
    try {
      await requireUser(req("/api/admin/users", withCookie({}, counselorToken)));
    } catch (e) { threw = e; }
    assert.ok(threw, "requireUser must throw for disabled consultant");
    assert.equal(threw.status, 401);
    store().consultants[COUNSELOR_ID].is_active = 1;
  });

  await check("demoted admin loses admin access on next request (live role read)", async () => {
    // Target was an admin with a live session; an admin then demotes
    // them. The next request's session JOIN returns role='CONSULTANT'
    // (mirroring the fresh consultants.role) → 403, no cookie wait.
    store().consultants[TARGET_ID].role = "ADMIN";
    addSession(targetToken, store().consultants[TARGET_ID]);
    await requireAdmin(req("/api/admin/users", withCookie({}, targetToken))); // admin now
    store().consultants[TARGET_ID].role = "CONSULTANT";
    store().sessionRows[tokenHash(targetToken)].role = "CONSULTANT"; // fresh JOIN result
    let threw: any = null;
    try {
      await requireAdmin(req("/api/admin/users", withCookie({}, targetToken)));
    } catch (e) { threw = e; }
    assert.ok(threw, "requireAdmin must throw for demoted admin");
    assert.equal(threw.status, 403);
    store().consultants[TARGET_ID].role = "CONSULTANT";
  });

  await check("login with valid credentials → 200 + working session", async () => {
    const res = await login(req("/api/auth/login",
      json({ email: "target@dvivid.test", password: "brandNewPass9" })));
    assert.equal(res.status, 200);
    const cookie = res.cookies.get("dvivid_session")?.value;
    assert.ok(cookie && cookie.length === 64, "session cookie must be set");
    const session = await requireUser(req("/api/auth/me", withCookie({}, cookie!)));
    assert.equal(session.email, "target@dvivid.test");
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main();
