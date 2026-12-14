// ============================================================
// POST /api/profiler/profiles/[id]/send-intake
// 1-click send of the student questionnaire link on WhatsApp
// (and optionally email). Creates the link when none is live.
// deliveryMode "whatsapp_web" (no API needed): returns a wa.me URL
// with the counselor's rendered template for the browser to open.
// Delivery metadata lives in profile_json.autopilot.delivery.
// ============================================================
import { NextRequest } from "next/server";
import { AuthError, authErrorResponse } from "@/lib/auth/consultant-session";
import { jsonNoStore, requireUser } from "@/lib/auth/rbac";
import { emitEvent } from "@/lib/observability/events";
import { getProfilerProfile, updateProfilerProfile } from "@/lib/profiler/profiler-store";
import { intakeShareUrl, isIntakeLinkActive, issueIntakeLink } from "@/lib/profiler/intake-link";
import { autopilotStateFor, readAutopilot, type DeliveryData } from "@/lib/profiler/intake-followup";
import { getCounselorSettings } from "@/lib/settings/counselor-settings";
import {
  DEFAULT_WHATSAPP_REMINDER_TEMPLATE, DEFAULT_WHATSAPP_TEMPLATE,
  DEFAULT_WHATSAPP_UPLOAD_REMINDER_TEMPLATE, DEFAULT_WHATSAPP_UPLOAD_TEMPLATE,
  buildWaMeUrl, renderWhatsAppTemplate,
} from "@/lib/settings/whatsapp-template";
import {
  DeliveryInputError, getDeliveryConfigStatus, normalizeStudentEmail, normalizeWhatsAppPhone,
  sendEmailIntakeLink, sendWhatsAppIntakeLink, type DeliveryPurpose,
} from "@/lib/profiler/student-delivery";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

const WHATSAPP_COOLDOWN_MS = 60_000;
const inFlight = new Set<string>();

export async function POST(request: NextRequest, { params }: Params) {
  let lockKey: string | null = null;
  try {
    const me = await requireUser(request);
    const { id } = await params;
    const body = (await request.json().catch(() => ({}))) ?? {};
    const purpose: DeliveryPurpose = body.mode === "reminder" ? "reminder" : "initial";
    const wantWhatsApp = body.sendWhatsApp !== false;
    const webMode = wantWhatsApp && body.deliveryMode === "whatsapp_web";
    const wantEmail = body.sendEmail === true;
    if (!wantWhatsApp && !wantEmail) {
      return jsonNoStore({ error: "Choose WhatsApp or email to send the link.", code: "NO_CHANNEL" }, { status: 400 });
    }

    const rec = await getProfilerProfile(id);
    if (!rec) return jsonNoStore({ error: "Profile not found.", code: "NOT_FOUND" }, { status: 404 });
    if (rec.status === "SUBMITTED" || rec.status === "SOP_READY") {
      return jsonNoStore({ error: "The student has already submitted their answers — no need to send the link again.", code: "ALREADY_SUBMITTED" }, { status: 409 });
    }
    const state = autopilotStateFor(rec);
    if (state === "analyzing_uploads") {
      return jsonNoStore({ error: "The student's documents are still being analyzed — send the questionnaire link once it finishes.", code: "ANALYZING" }, { status: 409 });
    }
    if (state === "analysis_failed") {
      return jsonNoStore({ error: "The document analysis failed — retry it (or upload the files yourself) before sending the questionnaire link.", code: "ANALYSIS_FAILED" }, { status: 409 });
    }
    // Link 1 (awaiting_initial_uploads) has no questions yet — that's the point.
    if (state !== "awaiting_initial_uploads" && !rec.questions?.length) {
      return jsonNoStore({ error: "Add at least one question before sending the link.", code: "NO_QUESTIONS" }, { status: 400 });
    }

    // ---- validate contact details (edited values win over extracted ones) ----
    const phoneEdited = typeof body.phone === "string";
    const emailEdited = typeof body.email === "string";
    let phone: string | null = null;
    let email: string | null = null;
    try {
      if (wantWhatsApp) phone = normalizeWhatsAppPhone(phoneEdited ? body.phone : rec.profile?.phone);
      if (wantEmail) email = normalizeStudentEmail(emailEdited ? body.email : rec.profile?.email);
    } catch (e) {
      if (e instanceof DeliveryInputError) return jsonNoStore({ error: e.message, code: "INVALID_CONTACT" }, { status: 400 });
      throw e;
    }

    const config = getDeliveryConfigStatus();
    const whatsappReady = webMode || config.whatsappConfigured;
    if ((!wantWhatsApp || !whatsappReady) && (!wantEmail || !config.emailConfigured)) {
      return jsonNoStore({
        error: wantWhatsApp
          ? "WhatsApp API not connected yet — copy the link and send it yourself for now."
          : "Email sending is not connected yet — copy the link and send it yourself for now.",
        code: "DELIVERY_NOT_CONFIGURED", deliveryConfig: config,
      }, { status: 503 });
    }

    // ---- anti-spam: one WhatsApp per profile per minute ----
    const ap = readAutopilot(rec);
    const wa = ap.delivery?.whatsapp;
    const lastWa = Math.max(
      wa?.sentAt ? Date.parse(wa.sentAt) : 0,
      wa?.lastReminderAt ? Date.parse(wa.lastReminderAt) : 0,
    );
    // (wa.me opens the counselor's own WhatsApp — they press send, so no API spam risk.)
    if (wantWhatsApp && !webMode && config.whatsappConfigured && Date.now() - lastWa < WHATSAPP_COOLDOWN_MS) {
      return jsonNoStore({ error: "Already sent a moment ago — please wait 1 minute before resending.", code: "COOLDOWN" }, { status: 429 });
    }
    lockKey = rec.id;
    if (inFlight.has(lockKey)) {
      lockKey = null;
      return jsonNoStore({ error: "Already sent a moment ago — please wait 1 minute before resending.", code: "COOLDOWN" }, { status: 429 });
    }
    inFlight.add(lockKey);

    // ---- make sure a live link exists (counselor never creates it separately) ----
    let live = rec;
    if (!isIntakeLinkActive(rec)) {
      if (purpose === "reminder") {
        return jsonNoStore({ error: "There's no open link to remind about — send the link first.", code: "NO_ACTIVE_LINK" }, { status: 409 });
      }
      const issued = await issueIntakeLink(rec);
      if (!issued) return jsonNoStore({ error: "Could not create the student link.", code: "UPDATE_FAILED" }, { status: 500 });
      live = issued;
    }
    const intakeUrl = intakeShareUrl(request, live.intakeToken!);
    const first = String(rec.candidateName ?? "").trim().split(/\s+/)[0] || "there";
    const nowIso = new Date().toISOString();

    // ---- send (each channel independent — one failing never blocks the other) ----
    const delivery: DeliveryData = { ...(ap.delivery ?? {}) };
    const results: Record<string, { ok: boolean; error: string | null }> = {};
    let whatsappUrl: string | null = null;
    let whatsappMessage: string | null = null;
    if (webMode) {
      const settings = await getCounselorSettings(me.id);
      // Link 1 asks for documents; Link 2 asks the questionnaire questions.
      const template = state === "awaiting_initial_uploads"
        ? (purpose === "reminder" ? DEFAULT_WHATSAPP_UPLOAD_REMINDER_TEMPLATE : DEFAULT_WHATSAPP_UPLOAD_TEMPLATE)
        : purpose === "reminder" ? DEFAULT_WHATSAPP_REMINDER_TEMPLATE : (settings.whatsappTemplate || DEFAULT_WHATSAPP_TEMPLATE);
      whatsappMessage = renderWhatsAppTemplate(template, { student_name: first, link: intakeUrl, counselor_phone: settings.whatsappPhone });
      whatsappUrl = buildWaMeUrl(phone!, whatsappMessage);
      const prev = wa ?? { sentAt: null, lastReminderAt: null, reminderCount: 0 } as any;
      delivery.whatsapp = {
        status: "opened_whatsapp", to: phone, from: settings.whatsappPhone, provider: "whatsapp_web", messageId: null,
        sentAt: purpose === "initial" || !prev.sentAt ? nowIso : prev.sentAt,
        lastReminderAt: purpose === "reminder" ? nowIso : prev.lastReminderAt ?? null,
        reminderCount: (prev.reminderCount ?? 0) + (purpose === "reminder" ? 1 : 0),
        lastAttemptAt: nowIso, error: null,
      };
      results.whatsapp = { ok: true, error: null };
    } else if (wantWhatsApp) {
      if (!config.whatsappConfigured) {
        delivery.whatsapp = { ...(wa ?? { sentAt: null, lastReminderAt: null, reminderCount: 0, messageId: null }), status: "not_configured", to: phone, provider: null, lastAttemptAt: nowIso, error: "WhatsApp API is not connected." } as any;
        results.whatsapp = { ok: false, error: "WhatsApp API is not connected." };
      } else {
        const r = await sendWhatsAppIntakeLink({ to: phone!, studentFirstName: first, intakeUrl, purpose });
        results.whatsapp = { ok: r.ok, error: r.error };
        const prev = wa ?? { sentAt: null, lastReminderAt: null, reminderCount: 0 } as any;
        delivery.whatsapp = r.ok
          ? {
              status: "sent", to: phone, provider: r.provider, messageId: r.messageId,
              sentAt: purpose === "initial" || !prev.sentAt ? nowIso : prev.sentAt,
              lastReminderAt: purpose === "reminder" ? nowIso : prev.lastReminderAt ?? null,
              reminderCount: (prev.reminderCount ?? 0) + (purpose === "reminder" ? 1 : 0),
              lastAttemptAt: nowIso, error: null,
            }
          : {
              ...prev, status: "failed", to: phone, provider: r.provider,
              messageId: prev.messageId ?? null, reminderCount: prev.reminderCount ?? 0,
              sentAt: prev.sentAt ?? null, lastReminderAt: prev.lastReminderAt ?? null,
              lastAttemptAt: nowIso, error: r.error,
            };
      }
    }
    if (wantEmail) {
      if (!config.emailConfigured) {
        delivery.email = { status: "not_configured", to: email, sentAt: ap.delivery?.email?.sentAt ?? null, error: "Email sending is not connected." };
        results.email = { ok: false, error: "Email sending is not connected." };
      } else {
        const r = await sendEmailIntakeLink({ to: email!, studentFirstName: first, intakeUrl, purpose });
        results.email = { ok: r.ok, error: r.error };
        const prevSent = ap.delivery?.email?.sentAt ?? null;
        delivery.email = r.ok
          ? { status: "sent", to: email, sentAt: purpose === "initial" || !prevSent ? nowIso : prevSent, lastReminderAt: purpose === "reminder" ? nowIso : ap.delivery?.email?.lastReminderAt ?? null, error: null }
          : { status: "failed", to: email, sentAt: prevSent, lastReminderAt: ap.delivery?.email?.lastReminderAt ?? null, error: r.error };
      }
    }

    // ---- persist edited contact details + delivery (autopilot state untouched) ----
    const fresh = await getProfilerProfile(rec.id);
    const freshAp = readAutopilot(fresh ?? rec);
    await updateProfilerProfile(rec.id, {
      profile: {
        ...((fresh ?? rec).profile ?? {}),
        ...(phoneEdited && phone ? { phone } : {}),
        ...(emailEdited && email ? { email } : {}),
        autopilot: { ...freshAp, delivery },
      },
    });

    const anyOk = Object.values(results).some(r => r.ok);
    emitEvent("profiler_intake_sent", {
      profileId: rec.id, purpose, linkStage: state === "awaiting_initial_uploads" ? "document_upload" : "questionnaire",
      provider: delivery.whatsapp?.provider ?? null, mode: webMode ? "whatsapp_web" : "api",
      whatsapp: results.whatsapp ? (results.whatsapp.ok ? "sent" : "failed") : "skipped",
      email: results.email ? (results.email.ok ? "sent" : "failed") : "skipped",
    });
    const failures = Object.entries(results).filter(([, r]) => !r.ok).map(([ch, r]) => `${ch === "whatsapp" ? "WhatsApp" : "Email"}: ${r.error}`);
    return jsonNoStore({
      ok: anyOk, partial: anyOk && failures.length > 0, intakeUrl, delivery, results,
      ...(whatsappUrl ? { whatsappUrl, whatsappMessage } : {}),
      ...(failures.length ? { error: anyOk ? `Sent, but ${failures.join(" · ")}` : `Couldn't send — ${failures.join(" · ")}` } : {}),
    }, { status: anyOk ? 200 : 502 });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("profiler send-intake error:", error);
    return jsonNoStore({ error: "Could not send the link — please try again.", code: "SEND_ERROR" }, { status: 500 });
  } finally {
    if (lockKey) inFlight.delete(lockKey);
  }
}
