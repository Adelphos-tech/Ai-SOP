// ============================================================
// Counselor settings — GET/PUT /api/settings/whatsapp.
// Mocked DB — zero network.
// Run: NODE_OPTIONS="--import ./tests/mysql2-mock-preload.mjs" npx tsx tests/counselor-settings.test.ts
// ============================================================
import assert from "node:assert/strict";
import { createHash } from "crypto";
import { NextRequest } from "next/server";
import { GET, PUT } from "../src/app/api/settings/whatsapp/route";
import { DEFAULT_WHATSAPP_TEMPLATE, renderWhatsAppTemplate, buildWaMeUrl, formatPhoneForDisplay } from "../src/lib/settings/whatsapp-template";

let pass = 0, fail = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`PASS  ${name}`); }
  catch (e: any) { fail++; console.log(`FAIL  ${name}: ${e?.stack ?? e}`); }
}

const now = Date.now();
const tokenHash = (t: string) => createHash("sha256").update(t).digest("hex");
const people = [
  { id: "c-1", token: "a".repeat(64), email: "kai@dvivid.test", name: "Kai", role: "CONSULTANT" },
  { id: "c-2", token: "b".repeat(64), email: "ana@dvivid.test", name: "Ana", role: "ADMIN" },
];
globalThis.__MOCK_DB = {
  consultants: Object.fromEntries(people.map(p => [p.id, { ...p, password_hash: "x", organization_id: null, is_active: 1, created_at: new Date(), updated_at: new Date() }])),
  sessionRows: Object.fromEntries(people.map(p => [tokenHash(p.token), {
    session_id: `s-${p.id}`, expires_at: new Date(now + 3600_000), consultant_id: p.id, email: p.email, name: p.name, role: p.role, organization_id: null, is_active: 1,
  }])),
} as any;

const req = (init: RequestInit = {}, token?: string) => new NextRequest("http://localhost/api/settings/whatsapp", {
  ...init, headers: { ...(init.headers || {}), ...(token ? { cookie: `dvivid_session=${token}` } : {}) },
});
const put = (body: any, token = people[0].token) => PUT(req({ method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, token));

async function main() {
  await check("GET and PUT reject logged-out callers (401)", async () => {
    assert.equal((await GET(req())).status, 401);
    assert.equal((await put({ whatsappPhone: "9876543210" }, "")).status, 401);
  });

  await check("GET with nothing saved → null phone + default template", async () => {
    const d = await (await GET(req({}, people[0].token))).json();
    assert.equal(d.whatsappPhone, null);
    assert.equal(d.whatsappTemplate, DEFAULT_WHATSAPP_TEMPLATE);
    assert.equal(d.usingDefaultTemplate, true);
    assert.match(d.defaultTemplate, /\{\{student_name\}\}.*\{\{link\}\}/s);
  });

  await check("PUT normalises 9876543210 → +919876543210 and saves a custom template", async () => {
    const tpl = "Namaste {{student_name}}, here is your link: {{link}} — call {{counselor_phone}}";
    const res = await put({ whatsappPhone: "98765 43210", whatsappTemplate: tpl });
    assert.equal(res.status, 200);
    const d = await res.json();
    assert.equal(d.whatsappPhone, "+919876543210");
    assert.equal(d.whatsappTemplate, tpl);
    assert.equal(d.usingDefaultTemplate, false);
    const again = await (await GET(req({}, people[0].token))).json();
    assert.equal(again.whatsappPhone, "+919876543210");
    assert.equal(again.whatsappTemplate, tpl);
  });

  await check("settings are per counselor", async () => {
    const other = await (await GET(req({}, people[1].token))).json();
    assert.equal(other.whatsappPhone, null);
    assert.equal(other.usingDefaultTemplate, true);
  });

  await check("invalid phone → 400 plain English; template without {{link}} → 400", async () => {
    const bad = await put({ whatsappPhone: "call me maybe" });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /doesn't look like a phone number|isn't a valid mobile number/);
    const noLink = await put({ whatsappPhone: "9876543210", whatsappTemplate: "Hi {{student_name}}!" });
    assert.equal(noLink.status, 400);
    assert.match((await noLink.json()).error, /must include \{\{link\}\}/);
    // nothing changed
    assert.equal((await (await GET(req({}, people[0].token))).json()).whatsappTemplate.startsWith("Namaste"), true);
  });

  await check("Reset to Default (sending the default) and clearing the phone", async () => {
    const d = await (await put({ whatsappPhone: "", whatsappTemplate: DEFAULT_WHATSAPP_TEMPLATE })).json();
    assert.equal(d.whatsappPhone, null);
    assert.equal(d.usingDefaultTemplate, true);
    assert.equal(d.whatsappTemplate, DEFAULT_WHATSAPP_TEMPLATE);
  });

  await check("template rendering, wa.me URL and display formatting", () => {
    const msg = renderWhatsAppTemplate(DEFAULT_WHATSAPP_TEMPLATE, { student_name: "Priya", link: "https://x/intake/t", counselor_phone: "+919876543210" });
    assert.match(msg, /^Hi Priya!/);
    assert.match(msg, /https:\/\/x\/intake\/t/);
    assert.match(msg, /\+919876543210/);
    const noPhone = renderWhatsAppTemplate(DEFAULT_WHATSAPP_TEMPLATE, { student_name: "Priya", link: "L", counselor_phone: null });
    assert.ok(!noPhone.includes("{{") && !/Message me on WhatsApp at/.test(noPhone), "counselor-phone line dropped when unset");
    assert.equal(buildWaMeUrl("+919876543210", "Hi & bye"), "https://wa.me/919876543210?text=Hi%20%26%20bye");
    assert.equal(formatPhoneForDisplay("+919876543210"), "+91 98765 43210");
    assert.equal(formatPhoneForDisplay("+14155550100"), "+14155550100");
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
