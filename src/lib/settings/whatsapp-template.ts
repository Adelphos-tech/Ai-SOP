// ============================================================
// Counselor WhatsApp message templates (client-safe, no deps)
// ============================================================

export const WHATSAPP_TEMPLATE_PLACEHOLDERS = ["{{student_name}}", "{{link}}", "{{counselor_phone}}"] as const;

export const DEFAULT_WHATSAPP_TEMPLATE =
  "Hi {{student_name}}! This is your D-Vivid counselor. Please answer a few short questions for your Statement of Purpose — it takes about 10 minutes and your answers save automatically:\n{{link}}\n\nAny questions? Message me on WhatsApp at {{counselor_phone}}.";

export const DEFAULT_WHATSAPP_UPLOAD_TEMPLATE =
  "Hi {{student_name}}! This is your D-Vivid counselor. Please upload your academic documents — resume/CV, transcripts & marksheets, and any English test scorecard (IELTS/TOEFL/PTE) — here so we can start your Statement of Purpose:\n{{link}}\n\nAny questions? Message me on WhatsApp at {{counselor_phone}}.";

export const DEFAULT_WHATSAPP_UPLOAD_REMINDER_TEMPLATE =
  "Hi {{student_name}}, a gentle reminder to upload your documents for your Statement of Purpose:\n{{link}}\n\nAny questions? Message me on WhatsApp at {{counselor_phone}}.";

export const DEFAULT_WHATSAPP_REMINDER_TEMPLATE =
  "Hi {{student_name}}, a gentle reminder to finish your Statement of Purpose questionnaire — your earlier answers are saved:\n{{link}}\n\nAny questions? Message me on WhatsApp at {{counselor_phone}}.";

export const MAX_WHATSAPP_TEMPLATE_CHARS = 1000;

/** Fill placeholders; a missing counselor phone drops the line that mentions it. */
export function renderWhatsAppTemplate(template: string, vars: { student_name: string; link: string; counselor_phone: string | null }): string {
  let t = template;
  if (!vars.counselor_phone) {
    t = t.split("\n").filter(line => !line.includes("{{counselor_phone}}")).join("\n").replace(/\n{3,}/g, "\n\n");
  }
  const fill = (str: string, key: string, val: string) => str.split(key).join(val);
  t = fill(t, "{{student_name}}", vars.student_name || "there");
  t = fill(t, "{{link}}", vars.link);
  t = fill(t, "{{counselor_phone}}", vars.counselor_phone ?? "");
  return t.trim();
}

/** wa.me deep link — opens the counselor's WhatsApp straight to the student's chat. */
export function buildWaMeUrl(e164Phone: string, message: string): string {
  return `https://wa.me/${e164Phone.replace(/\D/g, "")}?text=${encodeURIComponent(message)}`;
}

/** "+919876543210" → "+91 98765 43210"; other numbers returned as-is. */
export function formatPhoneForDisplay(e164: string | null | undefined): string {
  if (!e164) return "";
  const m = /^\+91(\d{5})(\d{5})$/.exec(e164);
  return m ? `+91 ${m[1]} ${m[2]}` : e164;
}
