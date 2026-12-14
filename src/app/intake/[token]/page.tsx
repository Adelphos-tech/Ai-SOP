"use client";

// ============================================================
// /intake/[token] — public student questionnaire (Phase 2)
// Standalone branded page: no portal chrome, no login. The
// shareable token is the credential. Draft answers auto-save to
// localStorage so mobile students never lose typing.
// ============================================================

import { useCallback, useEffect, useMemo, useState } from "react";
import { useParams } from "next/navigation";

const MAX_CHARS = 3000;
const DRAFT_PREFIX = "intake_draft_";

interface IntakeQuestion {
  id: string;
  prompt: string;
  helperText: string | null;
  category: string | null;
  required: boolean;
  draftAnswer: string | null;
}

interface FollowUpQ {
  id: string;
  prompt: string;
  hint: string | null;
  category: string | null;
  required: boolean;
  draftAnswer: string | null;
}

interface RequestedDoc {
  id: string;
  label: string;
  reason: string;
  status: "pending" | "processing" | "uploaded" | "unavailable";
  note: string | null;
  fileName: string | null;
}

const DOC_ACCEPT = ".pdf,.jpg,.jpeg,.png,.docx";
const DOC_MAX_BYTES = 10 * 1024 * 1024;

/** Optional missing-document slots — uploading or skipping never blocks submission. */
function DocumentSlots({ token, docs, uploadsRemaining, onChange }: {
  token: string; docs: RequestedDoc[]; uploadsRemaining: number;
  onChange: (id: string, patch: Partial<RequestedDoc>, uploadsUsed?: number) => void;
}) {
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [notes, setNotes] = useState<Record<string, string>>(() => Object.fromEntries(docs.map(d => [d.id, d.note ?? ""])));
  if (!docs.length) return null;

  const setErr = (id: string, msg: string) => setErrs(e => ({ ...e, [id]: msg }));

  async function upload(d: RequestedDoc, file: File | undefined) {
    if (!file) return;
    setErr(d.id, "");
    const ext = file.name.slice(file.name.lastIndexOf(".")).toLowerCase();
    if (![".pdf", ".jpg", ".jpeg", ".png", ".docx"].includes(ext)) return setErr(d.id, "Please upload a PDF, JPG, PNG or Word (DOCX) file.");
    if (file.size > DOC_MAX_BYTES) return setErr(d.id, `This file is ${(file.size / 1048576).toFixed(1)} MB — the limit is 10 MB.`);
    if (uploadsRemaining <= 0) return setErr(d.id, "You've reached the upload limit — your counselor will take it from here.");
    setBusy(b => ({ ...b, [d.id]: true }));
    try {
      const form = new FormData();
      form.append("documentId", d.id);
      form.append("file", file);
      const res = await fetch(`/api/public/intake/${token}/upload`, { method: "POST", body: form });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Upload failed — please try again.");
      onChange(d.id, { status: "processing", fileName: file.name, note: null }, 1);
    } catch (e: any) {
      setErr(d.id, e?.message ?? "Upload failed — please try again.");
    } finally { setBusy(b => ({ ...b, [d.id]: false })); }
  }

  async function markUnavailable(d: RequestedDoc, unavailable: boolean, note?: string) {
    setErr(d.id, "");
    try {
      const res = await fetch(`/api/public/intake/${token}/upload`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ documentId: d.id, unavailable, note: note ?? notes[d.id] ?? "" }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not save — please try again.");
      onChange(d.id, { status: unavailable ? "unavailable" : "pending", note: unavailable ? (note ?? notes[d.id] ?? null) : null });
    } catch (e: any) { setErr(d.id, e?.message ?? "Could not save — please try again."); }
  }

  return (
    <div className="mt-7">
      <p className="text-sm font-semibold text-dvivid-text-primary">Optional: a few documents that would help</p>
      <p className="text-xs text-dvivid-text-muted mt-0.5">Upload if you have them handy (PDF, JPG, PNG or DOCX, up to 10 MB). You can still submit without them.</p>
      <div className="mt-3 space-y-3">
        {docs.map(d => {
          const done = d.status === "processing" || d.status === "uploaded";
          return (
            <div key={d.id} className="border border-dvivid-border rounded-card p-3.5">
              <p className="text-sm font-medium text-dvivid-text-primary">{d.label}</p>
              <p className="text-xs text-dvivid-text-muted mt-0.5">{d.reason}</p>
              {done ? (
                <p className="mt-2 text-xs text-dvivid-success font-medium">
                  ✓ Uploaded{d.fileName ? ` — ${d.fileName}` : ""}{d.status === "processing" ? " · checking it automatically" : ""}
                </p>
              ) : (
                <div className="mt-2.5 flex flex-wrap items-center gap-3">
                  {d.status !== "unavailable" && (
                    <label className={`inline-flex items-center px-3.5 py-2 rounded-button text-xs font-semibold border border-dvivid-primary text-dvivid-primary ${busy[d.id] ? "opacity-60" : "cursor-pointer hover:bg-dvivid-primary-light"}`}>
                      {busy[d.id] ? "Uploading…" : "Upload File"}
                      <input type="file" accept={DOC_ACCEPT} className="hidden" disabled={busy[d.id]}
                        onChange={e => { upload(d, e.target.files?.[0]); e.target.value = ""; }} />
                    </label>
                  )}
                  <label className="flex items-center gap-1.5 text-xs text-dvivid-text-secondary">
                    <input type="checkbox" checked={d.status === "unavailable"} onChange={e => markUnavailable(d, e.target.checked)} />
                    I don&apos;t have this right now
                  </label>
                </div>
              )}
              {d.status === "unavailable" && (
                <input value={notes[d.id] ?? ""} maxLength={200}
                  onChange={e => setNotes(n => ({ ...n, [d.id]: e.target.value }))}
                  onBlur={() => { if ((notes[d.id] ?? "") !== (d.note ?? "")) markUnavailable(d, true, notes[d.id] ?? ""); }}
                  placeholder="Optional note — e.g. Waiting on HR"
                  className="mt-2 w-full px-3 py-2 border border-dvivid-border rounded-input text-xs focus:outline-none focus:shadow-focus" />
              )}
              {errs[d.id] && <p className="mt-1.5 text-xs text-dvivid-error" role="alert">{errs[d.id]}</p>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

interface IntakeDto {
  candidateName: string;
  targetUniversity: string | null;
  targetProgram: string | null;
  degreeLevel: string | null;
  status: string;
  /** Link 1 (student-first): collects documents instead of questions. */
  stage?: string | null;
  expiresAt: string | null;
  submittedAt: string | null;
  /** 1 = initial questions · 2 = AI follow-up clarifications */
  step?: 1 | 2;
  questions: IntakeQuestion[];
  followUpQuestions?: FollowUpQ[];
  requestedDocuments?: RequestedDoc[];
  uploadsRemaining?: number;
}

const UPLOAD_MAX_FILES = 12;
const UPLOAD_EXTENSIONS = [".pdf", ".jpg", ".jpeg", ".png", ".docx"];

const UPLOAD_CHECKLIST = [
  "Resume / CV",
  "Academic transcripts & marksheets",
  "English test scorecard (IELTS / TOEFL / PTE / Duolingo)",
  "Work or internship letters (if any)",
];

/** Link 1 — the student's whole document batch, one submit, then done. */
function InitialUpload({ token, onDone }: { token: string; onDone: () => void }) {
  const [files, setFiles] = useState<File[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);

  const addFiles = (incoming: FileList | File[] | null) => {
    if (!incoming) return;
    setError("");
    const errs: string[] = [];
    setFiles(prev => {
      const next = [...prev];
      for (const f of Array.from(incoming)) {
        const ext = f.name.slice(f.name.lastIndexOf(".")).toLowerCase();
        if (!UPLOAD_EXTENSIONS.includes(ext)) { errs.push(`"${f.name}" — PDF, JPG, PNG or DOCX only.`); continue; }
        if (f.size > DOC_MAX_BYTES) { errs.push(`"${f.name}" is ${(f.size / 1048576).toFixed(1)} MB — the limit is 10 MB.`); continue; }
        if (f.size === 0) { errs.push(`"${f.name}" is empty.`); continue; }
        if (next.length >= UPLOAD_MAX_FILES) { errs.push(`You can upload at most ${UPLOAD_MAX_FILES} files.`); break; }
        if (next.some(x => x.name === f.name && x.size === f.size)) continue;
        next.push(f);
      }
      return next;
    });
    if (errs.length) setError(errs.join(" "));
  };

  const submitAll = async () => {
    if (!files.length || busy) return;
    setError("");
    setBusy(true);
    try {
      const form = new FormData();
      for (const f of files) form.append("files", f, f.name);
      const res = await fetch(`/api/public/intake/${token}/initial-upload`, { method: "POST", body: form });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409 || res.status === 410) { onDone(); return; } // already received — show the calm card
      if (!res.ok && res.status !== 202) throw new Error(data.error || "Could not send your documents — please try again.");
      onDone();
    } catch (e: any) {
      setError(e?.message ?? "Could not send your documents — check your connection and try again.");
    } finally { setBusy(false); }
  };

  const fmtSize = (n: number) => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;

  return (
    <>
      <p className="mt-2 text-sm text-dvivid-text-secondary">
        To start your Statement of Purpose, please upload these documents (whatever you have is fine):
      </p>
      <ul className="mt-3 space-y-1.5">
        {UPLOAD_CHECKLIST.map(item => (
          <li key={item} className="flex items-start gap-2 text-sm text-dvivid-text-secondary">
            <span className="mt-0.5 inline-block h-4 w-4 shrink-0 rounded-full border border-dvivid-primary/50 text-dvivid-primary text-[10px] leading-4 text-center">✓</span>
            {item}
          </li>
        ))}
      </ul>

      <label
        onDragOver={e => { e.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={e => { e.preventDefault(); setDragging(false); addFiles(e.dataTransfer.files); }}
        className={`mt-5 flex flex-col items-center justify-center gap-1.5 rounded-card border-2 border-dashed px-4 py-8 text-center cursor-pointer transition-colors ${dragging ? "border-dvivid-primary bg-dvivid-primary-light/40" : "border-dvivid-border bg-dvivid-surface-alt/40 hover:border-dvivid-primary/60"}`}
      >
        <span className="text-2xl" aria-hidden>📄</span>
        <span className="text-sm font-medium text-dvivid-primary">Tap to choose files, or drag them here</span>
        <span className="text-[11px] text-dvivid-text-muted">PDF, JPG, PNG or DOCX · up to 10 MB each · {UPLOAD_MAX_FILES} files max</span>
        <input type="file" accept={DOC_ACCEPT} multiple className="hidden" onChange={e => { addFiles(e.target.files); e.target.value = ""; }} />
      </label>

      {files.length > 0 && (
        <div className="mt-4 flex flex-wrap gap-2">
          {files.map((f, i) => (
            <span key={`${f.name}-${i}`} className="inline-flex items-center gap-1.5 pl-3 pr-1.5 py-1.5 rounded-full bg-dvivid-surface-alt border border-dvivid-border text-xs text-dvivid-text-primary">
              <span className="max-w-[180px] truncate">{f.name}</span>
              <span className="text-[10px] text-dvivid-text-muted">{fmtSize(f.size)}</span>
              <button type="button" onClick={() => setFiles(prev => prev.filter((_, j) => j !== i))}
                aria-label={`Remove ${f.name}`}
                className="ml-0.5 h-5 w-5 rounded-full text-dvivid-text-muted hover:bg-dvivid-error-light hover:text-dvivid-error">×</button>
            </span>
          ))}
        </div>
      )}

      {error && <p className="mt-4 text-sm text-dvivid-error" role="alert">{error}</p>}

      <button
        onClick={submitAll}
        disabled={!files.length || busy}
        className="mt-6 w-full sm:w-auto px-6 py-3 rounded-button bg-dvivid-primary text-white text-sm font-semibold hover:bg-dvivid-primary-dark transition-colors disabled:opacity-60"
      >
        {busy ? "Sending…" : `Submit All Documents${files.length ? ` (${files.length})` : ""}`}
      </button>
      {busy && (
        <p className="mt-3 text-xs text-dvivid-text-secondary flex items-center gap-2" role="status">
          <span className="inline-block h-3.5 w-3.5 border-2 border-dvivid-primary border-t-transparent rounded-full animate-spin" />
          Uploading your documents — keep this page open…
        </p>
      )}
    </>
  );
}

function StateCard({ title, body, tone }: { title: string; body: string; tone: "ok" | "warn" | "err" }) {
  const cls = tone === "ok" ? "border-dvivid-success/40 bg-dvivid-success-light/40"
    : tone === "warn" ? "border-dvivid-warning/40 bg-dvivid-warning-light/40"
    : "border-dvivid-error/40 bg-dvivid-error-light/40";
  return (
    <div className={`border rounded-card p-6 text-center ${cls}`}>
      <p className="text-base font-semibold text-dvivid-text-primary">{title}</p>
      <p className="text-sm text-dvivid-text-secondary mt-2 leading-relaxed">{body}</p>
    </div>
  );
}

export default function IntakePage() {
  const { token } = useParams<{ token: string }>();
  const [dto, setDto] = useState<IntakeDto | null>(null);
  const [state, setState] = useState<"loading" | "error" | "ready">("loading");
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [submittedAt, setSubmittedAt] = useState<string | null>(null);
  const [docsReceived, setDocsReceived] = useState(false);
  const [error, setError] = useState("");
  const [skipped, setSkipped] = useState<Record<string, boolean>>({});

  const draftKey = `${DRAFT_PREFIX}${token}`;

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/public/intake/${token}`);
        const data = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (!res.ok) {
          setDto({ candidateName: "", targetUniversity: null, targetProgram: null, degreeLevel: null, status: "INVALID", expiresAt: null, submittedAt: null, questions: [] });
          setState("ready");
          return;
        }
        const d = data.intake as IntakeDto;
        setDto(d);
        // Restore: server pre-fill (reopened link) first, local draft overrides.
        const base: Record<string, string> = {};
        for (const q of d.questions) if (q.draftAnswer) base[q.id] = q.draftAnswer;
        for (const q of d.followUpQuestions ?? []) if (q.draftAnswer) base[q.id] = q.draftAnswer;
        try {
          const saved = JSON.parse(localStorage.getItem(draftKey) ?? "null");
          if (saved && typeof saved === "object") Object.assign(base, saved);
        } catch { /* corrupt draft ignored */ }
        setAnswers(base);
        setState("ready");
      } catch {
        if (!cancelled) { setState("error"); }
      }
    })();
    return () => { cancelled = true; };
  }, [token, draftKey]);

  const setAnswer = (qid: string, v: string) => {
    setAnswers(prev => {
      const next = { ...prev, [qid]: v.slice(0, MAX_CHARS) };
      try { localStorage.setItem(draftKey, JSON.stringify(next)); } catch { /* storage full — non-fatal */ }
      return next;
    });
  };

  const requiredMissing = useMemo(
    () => (dto?.questions ?? []).filter(q => q.required && !(answers[q.id] ?? "").trim()),
    [dto, answers],
  );

  const followUpPending = useMemo(
    () => (dto?.followUpQuestions ?? []).filter(q => !skipped[q.id] && !(answers[q.id] ?? "").trim()),
    [dto, answers, skipped],
  );

  const submitRound2 = useCallback(async () => {
    if (!dto || submitting) return;
    setError("");
    if (followUpPending.length) {
      setError("Add a short answer or tick “Skip — I don't have more details” for each question.");
      document.getElementById(`qwrap-${followUpPending[0].id}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch(`/api/public/intake/${token}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          answers: (dto.followUpQuestions ?? []).map(q => ({
            questionId: q.id, answer: skipped[q.id] ? "" : (answers[q.id] ?? ""), skipped: !!skipped[q.id],
          })),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409 || res.status === 410) {
        setDto(d => d ? { ...d, status: res.status === 409 ? "SUBMITTED" : "EXPIRED" } : d);
        return;
      }
      if (!res.ok) throw new Error(data.error || "Could not submit — please try again.");
      try { localStorage.removeItem(draftKey); } catch { /* non-fatal */ }
      setSubmittedAt(data.submittedAt ?? new Date().toISOString());
      setDto(d => d ? { ...d, status: "SUBMITTED" } : d);
    } catch (e: any) {
      setError(e?.message ?? "Could not submit — please check your connection and try again.");
    } finally { setSubmitting(false); }
  }, [dto, submitting, followUpPending, token, answers, skipped, draftKey]);

  const submit = useCallback(async () => {
    if (!dto || submitting) return;
    setError("");
    if (requiredMissing.length) {
      setError(`Please answer ${requiredMissing.length} required question${requiredMissing.length === 1 ? "" : "s"} before submitting.`);
      const first = requiredMissing[0];
      document.getElementById(`qwrap-${first.id}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
      setTimeout(() => document.getElementById(`q-${first.id}`)?.focus(), 400);
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch(`/api/public/intake/${token}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          answers: dto.questions.map(q => ({
            questionId: q.id, prompt: q.prompt, answer: answers[q.id] ?? "",
          })),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409 || res.status === 410) {
        setDto(d => d ? { ...d, status: res.status === 409 ? "SUBMITTED" : "EXPIRED" } : d);
        return;
      }
      if (!res.ok) throw new Error(data.error || "Could not submit — please try again.");
      if (data.step === 2 && Array.isArray(data.followUpQuestions)) {
        // Round 1 is saved — move into the quick-clarification step.
        setDto(d => d ? { ...d, step: 2, followUpQuestions: data.followUpQuestions } : d);
        window.scrollTo({ top: 0, behavior: "smooth" });
        return;
      }
      try { localStorage.removeItem(draftKey); } catch { /* non-fatal */ }
      setSubmittedAt(data.submittedAt ?? new Date().toISOString());
      setDto(d => d ? { ...d, status: "SUBMITTED" } : d);
    } catch (e: any) {
      setError(e?.message ?? "Could not submit — please check your connection and try again.");
    } finally { setSubmitting(false); }
  }, [dto, submitting, requiredMissing, token, answers, draftKey]);

  const first = (dto?.candidateName ?? "").split(" ")[0] || "there";
  const heading = state === "ready" && dto?.status === "AWAITING_STUDENT" && dto.stage === "initial_upload"
    ? `Hi ${first}, please upload your documents`
    : state === "ready" && dto?.status === "AWAITING_STUDENT" && dto.step === 2
    ? `Almost done, ${first}! Just ${dto.followUpQuestions?.length ?? 1} quick clarification${(dto.followUpQuestions?.length ?? 1) === 1 ? "" : "s"}`
    : state === "ready" && dto?.status === "AWAITING_STUDENT"
    ? `Hi ${first}, please answer these questions for your Statement of Purpose`
    : "Student Questionnaire";

  return (
    <div className="min-h-screen bg-dvivid-page-bg">
      <div className="mx-auto max-w-2xl px-4 py-6 sm:py-10">
        {/* ---- brand header ---- */}
        <div className="flex items-center gap-3 mb-6">
          <img src="/dvivid_logo.png" alt="D-Vivid" className="h-9 w-9 rounded-lg object-contain bg-white border border-dvivid-border-light" />
          <div>
            <p className="text-sm font-semibold text-dvivid-text-primary leading-tight">D-Vivid Consultant</p>
            <p className="text-[11px] text-dvivid-text-muted leading-tight">Statement of Purpose · Student Intake</p>
          </div>
        </div>

        <div className="bg-white border border-dvivid-border rounded-card shadow-card p-5 sm:p-7">
          {state === "loading" && (
            <div className="flex items-center justify-center py-16">
              <span className="inline-block h-6 w-6 border-2 border-dvivid-primary border-t-transparent rounded-full animate-spin" />
            </div>
          )}

          {state === "error" && (
            <StateCard tone="err" title="Something went wrong"
              body="We couldn't load your questionnaire. Check your connection and reload the page — if it keeps failing, ask your counselor for a fresh link." />
          )}

          {state === "ready" && dto && (
            <>
              <h1 className="text-lg sm:text-xl font-semibold text-dvivid-text-primary">{heading}</h1>
              {(dto.targetUniversity || dto.targetProgram || dto.degreeLevel) && (
                <div className="mt-2 flex flex-wrap gap-2">
                  {[dto.targetProgram, dto.targetUniversity, dto.degreeLevel].filter(Boolean).map((t, i) => (
                    <span key={i} className="inline-flex px-2.5 py-1 rounded-full bg-dvivid-primary-light text-dvivid-primary text-[11px] font-medium">{t}</span>
                  ))}
                </div>
              )}

              {dto.status === "INVALID" && (
                <div className="mt-5"><StateCard tone="err" title="This link isn't valid"
                  body="The link may be wrong or was never issued. Please ask your counselor to send you a fresh questionnaire link." /></div>
              )}
              {dto.status === "REVOKED" && (
                <div className="mt-5"><StateCard tone="err" title="This link was revoked"
                  body="Your counselor has disabled this questionnaire link. Ask them for a new one if you still need to submit answers." /></div>
              )}
              {dto.status === "EXPIRED" && (
                <div className="mt-5"><StateCard tone="warn" title="This link has expired"
                  body="The questionnaire closed on its expiry date. Ask your counselor for a new link — it only takes them a moment." /></div>
              )}
              {dto.status === "DRAFT" && (
                <div className="mt-5"><StateCard tone="warn" title="Not open yet"
                  body="Your counselor hasn't opened this questionnaire yet. Try the link again a little later." /></div>
              )}
              {(dto.status === "SUBMITTED" || dto.status === "SOP_READY") && (
                <div className="mt-5"><StateCard tone="ok" title="All done! Your counselor can now generate your SOP."
                  body="Thank you — your answers are with your counselor and they'll use them to draft your Statement of Purpose. You don't need to do anything else on this page." /></div>
              )}

              {dto.status === "AWAITING_STUDENT" && (dto.stage === "initial_upload" || docsReceived) && !docsReceived && (
                <InitialUpload token={token} onDone={() => setDocsReceived(true)} />
              )}

              {dto.status === "AWAITING_STUDENT" && (dto.stage === "upload_received" || docsReceived) && (
                <div className="mt-5"><StateCard tone="ok" title="Documents received!"
                  body="Our team is reviewing them and will send you a short follow-up link on WhatsApp shortly. You don't need to do anything else on this page." /></div>
              )}

              {dto.status === "AWAITING_STUDENT" && !dto.stage && !docsReceived && dto.step === 2 && (
                <>
                  <p className="mt-2 text-sm text-dvivid-text-secondary">
                    Your first answers are saved. Adding a bit more detail here will make your SOP much stronger.
                  </p>
                  <div className="mt-5 space-y-5">
                    {(dto.followUpQuestions ?? []).map((q, i) => (
                      <div key={q.id} id={`qwrap-${q.id}`}
                        className={error && !skipped[q.id] && !(answers[q.id] ?? "").trim()
                          ? "rounded-card ring-2 ring-dvivid-error/50 p-2 -m-2" : undefined}>
                        <div className="flex items-start justify-between gap-2 mb-1.5">
                          <label htmlFor={`q-${q.id}`} className="text-sm font-medium text-dvivid-text-primary">
                            {i + 1}. {q.prompt}
                          </label>
                          {q.category && <span className="shrink-0 px-2 py-0.5 rounded-full bg-dvivid-surface-alt text-[10px] text-dvivid-text-muted">{q.category}</span>}
                        </div>
                        {q.hint && <p className="text-xs text-dvivid-text-muted mb-1.5">{q.hint}</p>}
                        <textarea
                          id={`q-${q.id}`}
                          value={answers[q.id] ?? ""}
                          onChange={e => setAnswer(q.id, e.target.value)}
                          rows={4}
                          maxLength={MAX_CHARS}
                          disabled={!!skipped[q.id]}
                          placeholder="Type your answer here…"
                          className="w-full px-3 py-2.5 border border-dvivid-border rounded-input text-sm focus:outline-none focus:shadow-focus resize-y disabled:opacity-50"
                        />
                        <div className="flex justify-between items-center mt-1">
                          <label className="flex items-center gap-1.5 text-[11px] text-dvivid-text-secondary">
                            <input type="checkbox" checked={!!skipped[q.id]}
                              onChange={e => setSkipped(s => ({ ...s, [q.id]: e.target.checked }))} />
                            Skip — I don&apos;t have more details
                          </label>
                          <span className="text-[11px] text-dvivid-text-muted tabular-nums">{(answers[q.id] ?? "").length}/{MAX_CHARS}</span>
                        </div>
                      </div>
                    ))}
                  </div>

                  <DocumentSlots token={token} docs={dto.requestedDocuments ?? []} uploadsRemaining={dto.uploadsRemaining ?? 0}
                    onChange={(id, patch, used) => setDto(d => d ? {
                      ...d,
                      requestedDocuments: (d.requestedDocuments ?? []).map(x => x.id === id ? { ...x, ...patch } : x),
                      uploadsRemaining: Math.max(0, (d.uploadsRemaining ?? 0) - (used ?? 0)),
                    } : d)} />

                  {error && <p className="mt-4 text-sm text-dvivid-error" role="alert">{error}</p>}

                  <button
                    onClick={submitRound2}
                    disabled={submitting}
                    className="mt-6 w-full sm:w-auto px-6 py-3 rounded-button bg-dvivid-primary text-white text-sm font-semibold hover:bg-dvivid-primary-dark transition-colors disabled:opacity-60"
                  >
                    {submitting ? "Submitting…" : "Finish & Submit"}
                  </button>
                </>
              )}

              {dto.status === "AWAITING_STUDENT" && !dto.stage && !docsReceived && dto.step !== 2 && (
                <>
                  <p className="mt-2 text-xs text-dvivid-text-muted">
                    {dto.questions.length} questions · required ones are marked · your typing is saved on this device automatically
                    {dto.expiresAt && <> · link valid until {new Date(dto.expiresAt).toLocaleDateString()}</>}
                  </p>
                  <div className="mt-5 space-y-5">
                    {dto.questions.map((q, i) => (
                      <div key={q.id} id={`qwrap-${q.id}`}
                        className={q.required && error && !(answers[q.id] ?? "").trim()
                          ? "rounded-card ring-2 ring-dvivid-error/50 p-2 -m-2" : undefined}>
                        <div className="flex items-start justify-between gap-2 mb-1.5">
                          <label htmlFor={`q-${q.id}`} className="text-sm font-medium text-dvivid-text-primary">
                            {i + 1}. {q.prompt}
                            {q.required && <span className="text-dvivid-error ml-1" aria-label="required">*</span>}
                          </label>
                          {q.category && <span className="shrink-0 px-2 py-0.5 rounded-full bg-dvivid-surface-alt text-[10px] text-dvivid-text-muted">{q.category}</span>}
                        </div>
                        {q.helperText && <p className="text-xs text-dvivid-text-muted mb-1.5">{q.helperText}</p>}
                        <textarea
                          id={`q-${q.id}`}
                          value={answers[q.id] ?? ""}
                          onChange={e => setAnswer(q.id, e.target.value)}
                          rows={4}
                          maxLength={MAX_CHARS}
                          placeholder="Type your answer here…"
                          className="w-full px-3 py-2.5 border border-dvivid-border rounded-input text-sm focus:outline-none focus:shadow-focus resize-y"
                        />
                        <div className="flex justify-between mt-1">
                          <span className="text-[11px] text-dvivid-text-muted">{q.required ? "Required" : "Optional"}</span>
                          <span className="text-[11px] text-dvivid-text-muted tabular-nums">{(answers[q.id] ?? "").length}/{MAX_CHARS}</span>
                        </div>
                      </div>
                    ))}
                  </div>

                  <DocumentSlots token={token} docs={dto.requestedDocuments ?? []} uploadsRemaining={dto.uploadsRemaining ?? 0}
                    onChange={(id, patch, used) => setDto(d => d ? {
                      ...d,
                      requestedDocuments: (d.requestedDocuments ?? []).map(x => x.id === id ? { ...x, ...patch } : x),
                      uploadsRemaining: Math.max(0, (d.uploadsRemaining ?? 0) - (used ?? 0)),
                    } : d)} />

                  {error && <p className="mt-4 text-sm text-dvivid-error" role="alert">{error}</p>}

                  <button
                    onClick={submit}
                    disabled={submitting}
                    className="mt-6 w-full sm:w-auto px-6 py-3 rounded-button bg-dvivid-primary text-white text-sm font-semibold hover:bg-dvivid-primary-dark transition-colors disabled:opacity-60"
                  >
                    {submitting ? "Submitting…" : "Submit Answers"}
                  </button>
                  {submitting && (
                    <p className="mt-3 text-xs text-dvivid-text-secondary flex items-center gap-2" role="status">
                      <span className="inline-block h-3.5 w-3.5 border-2 border-dvivid-primary border-t-transparent rounded-full animate-spin" />
                      Reviewing your answers to make sure we have everything for a strong SOP…
                    </p>
                  )}
                </>
              )}

              {submittedAt && dto.status === "SUBMITTED" && (
                <p className="mt-3 text-xs text-dvivid-text-muted">Submitted {new Date(submittedAt).toLocaleString()}</p>
              )}
            </>
          )}
        </div>

        <p className="mt-6 text-center text-[11px] text-dvivid-text-muted">
          Sent by your D-Vivid counselor · answers go straight to their desk
        </p>
      </div>
    </div>
  );
}
