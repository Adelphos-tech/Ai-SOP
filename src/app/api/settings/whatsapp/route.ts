// ============================================================
// GET / PUT /api/settings/whatsapp — the logged-in counselor's
// own WhatsApp number and pre-written message template.
// ============================================================
import { NextRequest } from "next/server";
import { AuthError, authErrorResponse } from "@/lib/auth/consultant-session";
import { jsonNoStore, requireUser } from "@/lib/auth/rbac";
import { getCounselorSettings, saveCounselorSettings } from "@/lib/settings/counselor-settings";
import { DEFAULT_WHATSAPP_TEMPLATE, MAX_WHATSAPP_TEMPLATE_CHARS } from "@/lib/settings/whatsapp-template";
import { DeliveryInputError, normalizeWhatsAppPhone } from "@/lib/profiler/student-delivery";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const payload = (s: { whatsappPhone: string | null; whatsappTemplate: string | null; updatedAt: string | null }) => ({
  whatsappPhone: s.whatsappPhone,
  whatsappTemplate: s.whatsappTemplate ?? DEFAULT_WHATSAPP_TEMPLATE,
  usingDefaultTemplate: !s.whatsappTemplate,
  defaultTemplate: DEFAULT_WHATSAPP_TEMPLATE,
  updatedAt: s.updatedAt,
});

export async function GET(request: NextRequest) {
  try {
    const me = await requireUser(request);
    return jsonNoStore(payload(await getCounselorSettings(me.id)));
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("settings whatsapp get error:", error);
    return jsonNoStore({ error: "Failed to load your settings.", code: "GET_ERROR" }, { status: 500 });
  }
}

export async function PUT(request: NextRequest) {
  try {
    const me = await requireUser(request);
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return jsonNoStore({ error: "Expected a JSON body.", code: "BAD_REQUEST" }, { status: 400 });
    }

    let whatsappPhone: string | null = null;
    const rawPhone = typeof body.whatsappPhone === "string" ? body.whatsappPhone.trim() : "";
    if (rawPhone) {
      try { whatsappPhone = normalizeWhatsAppPhone(rawPhone); }
      catch (e) {
        if (e instanceof DeliveryInputError) return jsonNoStore({ error: e.message, code: "INVALID_PHONE" }, { status: 400 });
        throw e;
      }
    }

    let whatsappTemplate: string | null = null;
    const rawTpl = typeof body.whatsappTemplate === "string" ? body.whatsappTemplate.replace(/\r\n/g, "\n").trim() : "";
    if (rawTpl && rawTpl !== DEFAULT_WHATSAPP_TEMPLATE) {
      if (rawTpl.length > MAX_WHATSAPP_TEMPLATE_CHARS) {
        return jsonNoStore({ error: `Keep the message under ${MAX_WHATSAPP_TEMPLATE_CHARS} characters.`, code: "TEMPLATE_TOO_LONG" }, { status: 400 });
      }
      if (!rawTpl.includes("{{link}}")) {
        return jsonNoStore({ error: "The message must include {{link}} so the student gets their questionnaire link.", code: "TEMPLATE_MISSING_LINK" }, { status: 400 });
      }
      whatsappTemplate = rawTpl;
    }

    await saveCounselorSettings(me.id, { whatsappPhone, whatsappTemplate });
    return jsonNoStore(payload(await getCounselorSettings(me.id)));
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("settings whatsapp put error:", error);
    return jsonNoStore({ error: "Failed to save your settings.", code: "PUT_ERROR" }, { status: 500 });
  }
}
