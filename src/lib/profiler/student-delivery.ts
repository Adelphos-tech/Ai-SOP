// ============================================================
// Smart Profiler — student delivery (WhatsApp + optional email)
// ============================================================
// Native fetch only — no provider SDKs. WhatsApp goes through the
// Meta WhatsApp Cloud API (default) or Twilio, always as a
// pre-approved Utility template; email goes through Resend.
// Secrets are read from env and never returned to callers.
// ============================================================

export type WhatsAppProvider = "meta" | "twilio";
export type DeliveryPurpose = "initial" | "reminder";

const SEND_TIMEOUT_MS = 15_000;

/** Plain-English input problem — callers map it to HTTP 400. */
export class DeliveryInputError extends Error {}

// ---------- phone ----------

/**
 * Normalise a student phone number to E.164 (+<country><number>).
 * Bare 10-digit numbers get WHATSAPP_DEFAULT_COUNTRY_CODE (default 91).
 */
export function normalizeWhatsAppPhone(raw: string | null | undefined): string {
  const input = String(raw ?? "").trim();
  if (!input) throw new DeliveryInputError("Add the student's WhatsApp number first.");
  let s = input.replace(/[\s\-().]/g, "");
  if (s.startsWith("00")) s = `+${s.slice(2)}`;
  const cc = (process.env.WHATSAPP_DEFAULT_COUNTRY_CODE || "91").replace(/\D/g, "") || "91";
  if (!s.startsWith("+")) {
    if (!/^\d+$/.test(s)) throw new DeliveryInputError(`"${input}" doesn't look like a phone number — use digits only, e.g. 9876543210 or +14155550100.`);
    if (s.length === 11 && s.startsWith("0")) s = s.slice(1); // trunk prefix, e.g. 09876543210
    if (s.length === 10) s = `+${cc}${s}`;
    else if (s.startsWith(cc) && s.length === cc.length + 10) s = `+${s}`;
    else throw new DeliveryInputError(`"${input}" isn't a valid mobile number — enter 10 digits or include the country code (e.g. +14155550100).`);
  }
  if (!/^\+[1-9]\d{7,14}$/.test(s)) {
    throw new DeliveryInputError(`"${input}" isn't a valid mobile number — enter 10 digits or include the country code (e.g. +14155550100).`);
  }
  return s;
}

export function normalizeStudentEmail(raw: string | null | undefined): string {
  const e = String(raw ?? "").trim();
  if (!e) throw new DeliveryInputError("Add the student's email address first.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) || e.length > 254) {
    throw new DeliveryInputError(`"${e}" doesn't look like a valid email address.`);
  }
  return e;
}

// ---------- config ----------

export function whatsappProvider(): WhatsAppProvider {
  return process.env.WHATSAPP_PROVIDER === "twilio" ? "twilio" : "meta";
}

function whatsappReady(p: WhatsAppProvider): boolean {
  const e = process.env;
  return p === "twilio"
    ? !!(e.TWILIO_ACCOUNT_SID && e.TWILIO_AUTH_TOKEN && e.TWILIO_WHATSAPP_FROM && e.TWILIO_WHATSAPP_CONTENT_SID_INITIAL)
    : !!(e.WHATSAPP_ACCESS_TOKEN && e.WHATSAPP_PHONE_NUMBER_ID);
}

/** Safe to send to the browser — booleans and provider name only. */
export function getDeliveryConfigStatus(): { whatsappConfigured: boolean; whatsappProvider: WhatsAppProvider | null; emailConfigured: boolean } {
  const p = whatsappProvider();
  const ready = whatsappReady(p);
  return {
    whatsappConfigured: ready,
    whatsappProvider: ready ? p : null,
    emailConfigured: !!(process.env.RESEND_API_KEY && process.env.EMAIL_FROM),
  };
}

// ---------- WhatsApp ----------

export interface SendResult { ok: boolean; provider: string; messageId: string | null; error: string | null }

async function readJson(res: Response): Promise<any> {
  try { return await res.json(); } catch { return null; }
}

export async function sendWhatsAppIntakeLink(opts: {
  to: string; studentFirstName: string; intakeUrl: string; purpose: DeliveryPurpose;
}): Promise<SendResult> {
  const provider = whatsappProvider();
  if (!whatsappReady(provider)) return { ok: false, provider, messageId: null, error: "WhatsApp API is not connected." };
  const first = (opts.studentFirstName || "there").slice(0, 60);
  try {
    if (provider === "twilio") {
      const e = process.env;
      const contentSid = opts.purpose === "reminder"
        ? (e.TWILIO_WHATSAPP_CONTENT_SID_REMINDER || e.TWILIO_WHATSAPP_CONTENT_SID_INITIAL!)
        : e.TWILIO_WHATSAPP_CONTENT_SID_INITIAL!;
      const from = e.TWILIO_WHATSAPP_FROM!.startsWith("whatsapp:") ? e.TWILIO_WHATSAPP_FROM! : `whatsapp:${e.TWILIO_WHATSAPP_FROM}`;
      const form = new URLSearchParams({
        To: `whatsapp:${opts.to}`, From: from, ContentSid: contentSid,
        ContentVariables: JSON.stringify({ "1": first, "2": opts.intakeUrl }),
      });
      const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(e.TWILIO_ACCOUNT_SID!)}/Messages.json`, {
        method: "POST",
        headers: {
          Authorization: `Basic ${Buffer.from(`${e.TWILIO_ACCOUNT_SID}:${e.TWILIO_AUTH_TOKEN}`).toString("base64")}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: form.toString(),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      const data = await readJson(res);
      if (!res.ok) return { ok: false, provider, messageId: null, error: String(data?.message ?? `Twilio error ${res.status}`).slice(0, 300) };
      return { ok: true, provider, messageId: data?.sid ?? null, error: null };
    }

    const e = process.env;
    const version = e.WHATSAPP_API_VERSION || "v27.0";
    const template = opts.purpose === "reminder"
      ? (e.WHATSAPP_TEMPLATE_REMINDER || "dvivid_sop_followup_reminder")
      : (e.WHATSAPP_TEMPLATE_INITIAL || "dvivid_sop_intake_link");
    const res = await fetch(`https://graph.facebook.com/${version}/${encodeURIComponent(e.WHATSAPP_PHONE_NUMBER_ID!)}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${e.WHATSAPP_ACCESS_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: opts.to.replace(/^\+/, ""),
        type: "template",
        template: {
          name: template,
          language: { code: e.WHATSAPP_TEMPLATE_LANG || "en" },
          components: [{
            type: "body",
            parameters: [{ type: "text", text: first }, { type: "text", text: opts.intakeUrl }],
          }],
        },
      }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    const data = await readJson(res);
    if (!res.ok) return { ok: false, provider, messageId: null, error: String(data?.error?.message ?? `WhatsApp error ${res.status}`).slice(0, 300) };
    return { ok: true, provider, messageId: data?.messages?.[0]?.id ?? null, error: null };
  } catch (err: any) {
    return { ok: false, provider, messageId: null, error: err?.name === "TimeoutError" ? "WhatsApp did not respond in time." : String(err?.message ?? err).slice(0, 300) };
  }
}

// ---------- email (Resend) ----------

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

export function buildIntakeEmail(opts: { studentFirstName: string; intakeUrl: string; purpose: DeliveryPurpose }) {
  const first = opts.studentFirstName || "there";
  const reminder = opts.purpose === "reminder";
  const subject = reminder ? "Reminder: a few quick details for your Statement of Purpose" : "A few questions for your Statement of Purpose";
  const line = reminder
    ? "Just a friendly reminder — a couple of quick answers will help us finish a strong Statement of Purpose for you."
    : "Your counselor has prepared a few short questions so we can write a strong Statement of Purpose for you. It takes about 10 minutes and your answers save automatically.";
  const text = `Hi ${first},\n\n${line}\n\nOpen your questionnaire: ${opts.intakeUrl}\n\nThank you,\nYour D-Vivid counselor`;
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f6f7fb;font-family:Arial,Helvetica,sans-serif;color:#1f2937">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px">
<tr><td style="padding:28px">
<p style="margin:0 0 12px;font-size:16px">Hi ${esc(first)},</p>
<p style="margin:0 0 22px;font-size:14px;line-height:1.6;color:#4b5563">${esc(line)}</p>
<p style="margin:0 0 22px"><a href="${esc(opts.intakeUrl)}" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;font-weight:bold;font-size:14px;padding:12px 22px;border-radius:8px">${reminder ? "Finish My Answers" : "Answer My Questions"}</a></p>
<p style="margin:0;font-size:12px;color:#9ca3af">Or paste this link into your browser:<br><span style="word-break:break-all">${esc(opts.intakeUrl)}</span></p>
<p style="margin:22px 0 0;font-size:13px;color:#4b5563">Thank you,<br>Your D-Vivid counselor</p>
</td></tr></table></body></html>`;
  return { subject, text, html };
}

export async function sendEmailIntakeLink(opts: {
  to: string; studentFirstName: string; intakeUrl: string; purpose: DeliveryPurpose;
}): Promise<SendResult> {
  const { RESEND_API_KEY, EMAIL_FROM } = process.env;
  if (!RESEND_API_KEY || !EMAIL_FROM) return { ok: false, provider: "resend", messageId: null, error: "Email sending is not connected." };
  try {
    const { subject, text, html } = buildIntakeEmail(opts);
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: EMAIL_FROM, to: [opts.to], subject, html, text }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    const data = await readJson(res);
    if (!res.ok) return { ok: false, provider: "resend", messageId: null, error: String(data?.message ?? `Email error ${res.status}`).slice(0, 300) };
    return { ok: true, provider: "resend", messageId: data?.id ?? null, error: null };
  } catch (err: any) {
    return { ok: false, provider: "resend", messageId: null, error: err?.name === "TimeoutError" ? "Email service did not respond in time." : String(err?.message ?? err).slice(0, 300) };
  }
}
