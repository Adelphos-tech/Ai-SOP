"use client";

// ============================================================
// /settings — the signed-in counselor's own preferences.
// WhatsApp number + the pre-written message used by the 1-click
// "Send on WhatsApp" button on Smart Profiler profiles.
// ============================================================

import { useCallback, useEffect, useState } from "react";
import { PageContainer, PageHeader, PrimaryButton, SecondaryButton, LoadingRows, ErrorState } from "@/components/ui";
import {
  DEFAULT_WHATSAPP_TEMPLATE, MAX_WHATSAPP_TEMPLATE_CHARS, formatPhoneForDisplay, renderWhatsAppTemplate,
} from "@/lib/settings/whatsapp-template";

export default function SettingsPage() {
  const [state, setState] = useState<"loading" | "ready" | "error" | "unauth">("loading");
  const [phone, setPhone] = useState("");
  const [template, setTemplate] = useState(DEFAULT_WHATSAPP_TEMPLATE);
  const [savedPhone, setSavedPhone] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "err"; text: string } | null>(null);

  const load = useCallback(async () => {
    setState("loading");
    try {
      const res = await fetch("/api/settings/whatsapp");
      if (res.status === 401) { setState("unauth"); return; }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error();
      setPhone(data.whatsappPhone ?? "");
      setSavedPhone(data.whatsappPhone ?? null);
      setTemplate(data.whatsappTemplate ?? DEFAULT_WHATSAPP_TEMPLATE);
      setState("ready");
    } catch { setState("error"); }
  }, []);
  useEffect(() => { load(); }, [load]);

  async function save() {
    setSaving(true); setNotice(null);
    try {
      const res = await fetch("/api/settings/whatsapp", {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ whatsappPhone: phone, whatsappTemplate: template }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not save your settings.");
      setPhone(data.whatsappPhone ?? "");
      setSavedPhone(data.whatsappPhone ?? null);
      setTemplate(data.whatsappTemplate ?? DEFAULT_WHATSAPP_TEMPLATE);
      setNotice({ tone: "ok", text: "Settings saved — the Send on WhatsApp button now uses them." });
    } catch (e: any) {
      setNotice({ tone: "err", text: e?.message ?? "Could not save your settings." });
    } finally { setSaving(false); }
  }

  const preview = renderWhatsAppTemplate(template || DEFAULT_WHATSAPP_TEMPLATE, {
    student_name: "Priya", link: "https://sop.adelphostech.com/intake/abc123", counselor_phone: savedPhone,
  });

  return (
    <PageContainer>
      <PageHeader title="Settings" subtitle="Your WhatsApp details for sending questionnaire links to students." />

      {state === "loading" && <LoadingRows />}
      {state === "error" && <ErrorState description="We couldn't load your settings." onRetry={load} />}
      {state === "unauth" && <ErrorState title="Please sign in" description="Your session has ended — sign in again to edit your settings." />}

      {state === "ready" && (
        <div className="max-w-2xl space-y-5">
          {notice && (
            <div role="status" className={`rounded-input border px-3 py-2 text-sm ${notice.tone === "ok" ? "border-dvivid-success/40 bg-dvivid-success-light/40 text-dvivid-success" : "border-dvivid-error/40 bg-dvivid-error-light/40 text-dvivid-error"}`}>
              {notice.text}
            </div>
          )}

          <section className="bg-white border border-dvivid-border rounded-card p-5">
            <label className="block">
              <span className="block text-sm font-semibold text-dvivid-text-primary">My WhatsApp Number</span>
              <span className="block text-xs text-dvivid-text-muted mt-0.5 mb-2">
                Shown to students in your message so they know who to contact. 10-digit Indian numbers get +91 automatically.
              </span>
              <input value={phone} onChange={e => setPhone(e.target.value)} inputMode="tel"
                placeholder="98765 43210 or +1 415 555 0100"
                className="w-72 px-3 py-2 border border-dvivid-border rounded-input text-sm focus:outline-none focus:shadow-focus" />
            </label>
            {savedPhone && <p className="mt-1.5 text-xs text-dvivid-text-secondary">Saved as {formatPhoneForDisplay(savedPhone)}</p>}
          </section>

          <section className="bg-white border border-dvivid-border rounded-card p-5">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-sm font-semibold text-dvivid-text-primary">Default Pre-Written Message</p>
                <p className="text-xs text-dvivid-text-muted mt-0.5">
                  Use <code>{"{{student_name}}"}</code>, <code>{"{{link}}"}</code> and <code>{"{{counselor_phone}}"}</code> — they&apos;re filled in automatically. <code>{"{{link}}"}</code> is required.
                </p>
              </div>
              <SecondaryButton onClick={() => setTemplate(DEFAULT_WHATSAPP_TEMPLATE)} disabled={template === DEFAULT_WHATSAPP_TEMPLATE}>
                Reset to Default
              </SecondaryButton>
            </div>
            <textarea value={template} onChange={e => setTemplate(e.target.value)} rows={6} maxLength={MAX_WHATSAPP_TEMPLATE_CHARS}
              className="mt-3 w-full px-3 py-2 border border-dvivid-border rounded-input text-sm leading-relaxed focus:outline-none focus:shadow-focus" />
            <div className="flex justify-end text-[11px] text-dvivid-text-muted tabular-nums">{template.length}/{MAX_WHATSAPP_TEMPLATE_CHARS}</div>
            <p className="mt-3 text-xs font-semibold uppercase tracking-wide text-dvivid-text-muted">Preview</p>
            <p className="mt-1 text-sm text-dvivid-text-secondary whitespace-pre-wrap bg-dvivid-surface-alt/60 rounded-input p-3">{preview}</p>
          </section>

          <PrimaryButton onClick={save} disabled={saving}>{saving ? "Saving…" : "Save Settings"}</PrimaryButton>
        </div>
      )}
    </PageContainer>
  );
}
