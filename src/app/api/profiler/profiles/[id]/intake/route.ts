// ============================================================
// POST   /api/profiler/profiles/[id]/intake — generate/share link
// PATCH  /api/profiler/profiles/[id]/intake — REOPEN | REVOKE | REGENERATE
// ============================================================
import { NextRequest } from "next/server";
import { randomBytes } from "crypto";
import { AuthError, authErrorResponse } from "@/lib/auth/consultant-session";
import { jsonNoStore, requireUser } from "@/lib/auth/rbac";
import { getProfilerProfile, updateProfilerIntake } from "@/lib/profiler/profiler-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Public origin for shareable links. `request.url` behind nginx carries the
 * upstream scheme (http) — the real scheme lives in x-forwarded-proto and the
 * public host in Host. Never produce a localhost/127.0.0.1 link.
 */
function publicOrigin(request: NextRequest): string {
  const proto = (request.headers.get("x-forwarded-proto") ?? "https").split(",")[0].trim();
  const host = (request.headers.get("x-forwarded-host") ?? request.headers.get("host") ?? new URL(request.url).host).split(",")[0].trim();
  return `${proto}://${host}`;
}

const shareUrl = (request: NextRequest, token: string) =>
  `${publicOrigin(request)}/intake/${token}`;

const linkPayload = (request: NextRequest, rec: any) => ({
  token: rec.intakeToken,
  shareUrl: rec.intakeToken ? shareUrl(request, rec.intakeToken) : null,
  expiresAt: rec.intakeExpiresAt ?? null,
  status: rec.status,
});

export async function POST(request: NextRequest, { params }: Params) {
  try {
    await requireUser(request);
    const { id } = await params;
    const body = await request.json().catch(() => ({})) as { regenerate?: boolean } | null;

    const rec = await getProfilerProfile(id);
    if (!rec) return jsonNoStore({ error: "Profile not found.", code: "NOT_FOUND" }, { status: 404 });

    if (!rec.questions?.length) {
      return jsonNoStore({ error: "Add at least one question before sharing the link.", code: "NO_QUESTIONS" }, { status: 400 });
    }

    const active = rec.status === "AWAITING_STUDENT" && rec.intakeToken
      && rec.intakeExpiresAt && new Date(rec.intakeExpiresAt).getTime() > Date.now();
    if (active && body?.regenerate !== true) {
      // Previously sent URLs keep working — return the live link as-is.
      return jsonNoStore(linkPayload(request, rec));
    }

    const token = randomBytes(24).toString("base64url");
    const expiresAt = new Date(Date.now() + 14 * DAY_MS);
    const ok = await updateProfilerIntake(rec.id, {
      intakeToken: token, intakeExpiresAt: expiresAt, status: "AWAITING_STUDENT",
    });
    if (!ok) return jsonNoStore({ error: "Could not create the link.", code: "UPDATE_FAILED" }, { status: 500 });
    return jsonNoStore(linkPayload(request, { ...rec, intakeToken: token, intakeExpiresAt: expiresAt.toISOString(), status: "AWAITING_STUDENT" }), { status: 201 });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("intake link create error:", error);
    return jsonNoStore({ error: "Could not create the link.", code: "CREATE_ERROR" }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest, { params }: Params) {
  try {
    await requireUser(request);
    const { id } = await params;
    const body = await request.json().catch(() => null) as { action?: string } | null;
    const action = body?.action;

    const rec = await getProfilerProfile(id);
    if (!rec) return jsonNoStore({ error: "Profile not found.", code: "NOT_FOUND" }, { status: 404 });

    if (action === "REOPEN") {
      if (rec.status !== "SUBMITTED" && rec.status !== "SOP_READY") {
        return jsonNoStore({ error: "Only a submitted questionnaire can be reopened.", code: "BAD_STATE" }, { status: 409 });
      }
      const expiresAt = new Date(Date.now() + 7 * DAY_MS);
      const ok = await updateProfilerIntake(rec.id, {
        status: "AWAITING_STUDENT", intakeExpiresAt: expiresAt,
      });
      if (!ok) return jsonNoStore({ error: "Could not reopen the link.", code: "UPDATE_FAILED" }, { status: 500 });
      const fresh = await getProfilerProfile(id);
      return jsonNoStore(linkPayload(request, fresh));
    }

    if (action === "REVOKE") {
      const ok = await updateProfilerIntake(rec.id, { status: "REVOKED" });
      if (!ok) return jsonNoStore({ error: "Could not revoke the link.", code: "UPDATE_FAILED" }, { status: 500 });
      const fresh = await getProfilerProfile(id);
      return jsonNoStore(linkPayload(request, fresh));
    }

    if (action === "REGENERATE") {
      const token = randomBytes(24).toString("base64url");
      const expiresAt = new Date(Date.now() + 14 * DAY_MS);
      const ok = await updateProfilerIntake(rec.id, {
        intakeToken: token, intakeExpiresAt: expiresAt, status: "AWAITING_STUDENT",
      });
      if (!ok) return jsonNoStore({ error: "Could not regenerate the link.", code: "UPDATE_FAILED" }, { status: 500 });
      const fresh = await getProfilerProfile(id);
      return jsonNoStore(linkPayload(request, fresh), { status: 201 });
    }

    return jsonNoStore({ error: "Unknown action — expected REOPEN, REVOKE or REGENERATE.", code: "BAD_ACTION" }, { status: 400 });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("intake lifecycle error:", error);
    return jsonNoStore({ error: "Could not update the link.", code: "UPDATE_ERROR" }, { status: 500 });
  }
}
