// ============================================================
// Smart Profiler — shareable intake link helpers (server)
// ============================================================
import type { NextRequest } from "next/server";
import { randomBytes } from "crypto";
import { updateProfilerIntake, type ProfilerRecord } from "./profiler-store";

const DAY_MS = 24 * 60 * 60 * 1000;
export const INTAKE_LINK_DAYS = 14;

/**
 * Public origin for shareable links. `request.url` behind nginx carries the
 * upstream scheme (http) — the real scheme lives in x-forwarded-proto and the
 * public host in Host. Never produce a localhost/127.0.0.1 link.
 */
export function publicOrigin(request: NextRequest): string {
  const proto = (request.headers.get("x-forwarded-proto") ?? "https").split(",")[0].trim();
  const host = (request.headers.get("x-forwarded-host") ?? request.headers.get("host") ?? new URL(request.url).host).split(",")[0].trim();
  return `${proto}://${host}`;
}

export const intakeShareUrl = (request: NextRequest, token: string) => `${publicOrigin(request)}/intake/${token}`;

export const isIntakeLinkActive = (rec: Pick<ProfilerRecord, "status" | "intakeToken" | "intakeExpiresAt">) =>
  rec.status === "AWAITING_STUDENT" && !!rec.intakeToken
  && !!rec.intakeExpiresAt && new Date(rec.intakeExpiresAt).getTime() > Date.now();

/** Issue a fresh 14-day token and open the questionnaire. Returns the updated record fields. */
export async function issueIntakeLink(rec: ProfilerRecord): Promise<ProfilerRecord | null> {
  const token = randomBytes(24).toString("base64url");
  const expiresAt = new Date(Date.now() + INTAKE_LINK_DAYS * DAY_MS);
  const ok = await updateProfilerIntake(rec.id, { intakeToken: token, intakeExpiresAt: expiresAt, status: "AWAITING_STUDENT" });
  return ok ? { ...rec, intakeToken: token, intakeExpiresAt: expiresAt.toISOString(), status: "AWAITING_STUDENT" } : null;
}
