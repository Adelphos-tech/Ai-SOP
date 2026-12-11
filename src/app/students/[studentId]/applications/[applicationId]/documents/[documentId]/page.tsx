"use client";

import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import { PROMPT_SOURCE_LABELS } from "@/lib/application/application-types";
import { getProfileReadiness } from "@/lib/application/intake-completion";
import {
  PageContainer, Breadcrumb, PrimaryButton, SecondaryButton,
  SectionCard, StatusBadge,
} from "@/components/ui";
import { WorkflowStepper } from "@/components/ui/WorkflowStepper";
import { GenerationProgressCard } from "@/components/generation/GenerationProgressCard";
import { DocumentRichEditor } from "@/components/documents/DocumentRichEditor";
import { createSingleFlightSubmitter, requestGenerate, resolveVersionContent } from "@/lib/application/generate-client";
import { decidePollAction, isTransportFailure } from "@/lib/application/generation-ui-state";

interface Document {
  id: string;
  applicationId: string;
  documentType: string;
  documentTitle: string;
  promptText: string;
  promptSource: string;
  wordMin?: number;
  wordMax?: number;
  characterLimit?: number;
  pageLimit?: number;
  specialInstructions?: string;
  facultyInstructions?: string;
  formattingInstructions?: string;
  requirementsStatus: string;
  generationStatus: string;
  reviewStatus: string;
  currentVersionId?: string;
  approvedVersionId?: string;
  createdAt: string;
  updatedAt: string;
}

type RequirementFieldSource = "DOCUMENT" | "UNIVERSITY_REQUIREMENTS" | "OFFICIAL_REQUIREMENT" | "DEFAULT_TEMPLATE";

interface ResolvedRequirements {
  promptText?: string;
  promptSource?: string;
  wordMin?: number;
  wordMax?: number;
  characterLimit?: number;
  pageLimit?: number;
  resolutionPath?: string;
  fieldSources?: Partial<Record<string, RequirementFieldSource>>;
}

const REQUIREMENT_SOURCE_LABELS: Record<RequirementFieldSource, string> = {
  DOCUMENT: "Document override",
  UNIVERSITY_REQUIREMENTS: "University Requirements",
  OFFICIAL_REQUIREMENT: "Official requirement",
  DEFAULT_TEMPLATE: "D-Vivid default",
};

interface Version {
  id: string;
  documentId: string;
  versionNumber: number;
  content: string;
  contentFormat: string;
  createdByType: string;
  parentVersionId?: string;
  model?: string;
  generationId?: string;
  costUsd?: number;
  costInr?: number;
  createdAt: string;
}

interface Student {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
}

interface Application {
  id: string;
  studentId: string;
  universityName: string;
  programName: string;
  degree: string;
  country: string;
  intake: string;
  intakeYear: string;
}

interface GenerationResult {
  status: string;
  generationId: string;
  documentType: string;
  version: {
    id: string;
    versionNumber: number;
    content: string;
    wordCount: number;
    model: string;
    costUsd: number | null;
    costInr: number | null;
    factReview: any;
    compliance: any;
  };
  pipeline: {
    stages: number;
    duration: number;
    cost: any;
  };
  promptResolution: {
    source: string;
    path: string;
    mergedWithDefault: boolean;
  };
}

function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/** Convert internal blocking-reason codes into consultant-facing language. */
function humanizeBlockReason(reason: string): string {
  const text = reason.replace(/^[A-Z_]+:\s*/, "");
  if (/fact.?sheet|facts must be approved/i.test(reason)) {
    return "Applicant information hasn't been confirmed yet — review and confirm it in the intake.";
  }
  if (/no meaningful data|no student profile/i.test(reason)) {
    return "Applicant information is incomplete.";
  }
  if (/recommender/i.test(reason)) {
    return "Recommender details are required for a Letter of Recommendation.";
  }
  if (/visa/i.test(reason)) {
    return "Visa-specific information is required for a Visa SOP.";
  }
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export default function DocumentWorkspacePage() {
  const params = useParams();
  const router = useRouter();
  const studentId = params.studentId as string;
  const applicationId = params.applicationId as string;
  const documentId = params.documentId as string;

  const [document, setDocument] = useState<Document | null>(null);
  const [resolvedReqs, setResolvedReqs] = useState<ResolvedRequirements | null>(null);
  const [confirmDocDelete, setConfirmDocDelete] = useState(false);
  const [deletingDoc, setDeletingDoc] = useState(false);
  const [student, setStudent] = useState<Student | null>(null);
  const [application, setApplication] = useState<Application | null>(null);
  const [versions, setVersions] = useState<Version[]>([]);
  const [selectedVersion, setSelectedVersion] = useState<Version | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [generating, setGenerating] = useState(false);
  const [generationResult, setGenerationResult] = useState<GenerationResult | null>(null);
  const [generationError, setGenerationError] = useState("");
  const [generationBlockReasons, setGenerationBlockReasons] = useState<string[]>([]);
  const [profile, setProfile] = useState<any>(null);

  const [editorContent, setEditorContent] = useState("");
  const [editorBaseVersionId, setEditorBaseVersionId] = useState<string | null>(null);
  const [editorMode, setEditorMode] = useState<"view" | "edit">("edit");
  const editorRef = useRef<HTMLDivElement>(null);

  function focusEditor() {
    // ProseMirror's contentEditable div is the focusable surface.
    (editorRef.current?.querySelector(".ProseMirror") as HTMLElement | null)?.focus();
  }
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [showApproveConfirm, setShowApproveConfirm] = useState(false);
  const [approving, setApproving] = useState(false);
  const [approveError, setApproveError] = useState("");
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState("");
  // Live generation status polled from the server — the authoritative
  // source for stage progress, heartbeat, and cancellation state.
  const [liveStatus, setLiveStatus] = useState<any>(null);
  const [cancelling, setCancelling] = useState(false);

  const loadDocument = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await fetch(`/api/application/document?id=${documentId}&studentId=${studentId}`);
      if (!res.ok) {
        const data = await res.json();
        setError(data.error || "Document not found");
        return;
      }
      const data = await res.json();
      setDocument(data.document);
      setResolvedReqs(data.resolvedRequirements || null);

      const versionRes = await fetch(`/api/application/version?documentId=${documentId}`);
      if (versionRes.ok) {
        const versionData = await versionRes.json();
        const v: Version[] = versionData.versions || [];
        setVersions(v);
        const currentId = data.document?.currentVersionId;
        const current = currentId ? v.find(ver => ver.id === currentId) : null;
        const target = current || (v.length > 0 ? v[v.length - 1] : null);
        if (target) {
          setSelectedVersion(target);
          setEditorContent(target.content);
          setEditorBaseVersionId(target.id);
        }
      }

      if (data.document?.applicationId) {
        const appRes = await fetch(`/api/application/list?applicationId=${data.document.applicationId}&studentId=${studentId}`);
        if (appRes.ok) {
          const appData = await appRes.json();
          setApplication(appData.application);
        }
        // Fetch student separately since /api/application/list doesn't return student
        const studentRes = await fetch(`/api/application/student?id=${studentId}`);
        if (studentRes.ok) {
          const studentData = await studentRes.json();
          setStudent(studentData.student);
        }
        // Fetch profile for pre-generation readiness display
        const profileRes = await fetch(`/api/application/profile?studentId=${studentId}&applicationId=${applicationId}`);
        if (profileRes.ok) {
          const profileData = await profileRes.json();
          setProfile(profileData.profile);
        }
      }

      // One status fetch on load — surfaces a terminal run (CANCELLED/
      // FAILED) on revisit, and restores an active run after refresh.
      if (data.document?.generationStatus !== "GENERATING") {
        try {
          const sres = await fetch(`/api/application/document/generation-status?documentId=${documentId}&studentId=${studentId}`);
          if (sres.ok) {
            const sdata = await sres.json();
            if (sdata?.status === "CANCELLED" || sdata?.status === "FAILED" || sdata?.active) {
              setLiveStatus(sdata);
            }
          }
        } catch { /* non-fatal */ }
      }
    } catch {
      setError("Failed to load document");
    } finally {
      setLoading(false);
    }
  }, [documentId, studentId]);

  useEffect(() => {
    loadDocument();
  }, [loadDocument]);

  // ===== Live generation status polling =====
  // While the server reports an active run (QUEUED/RUNNING/
  // CANCEL_REQUESTED) — or the document is marked GENERATING — poll a
  // lightweight status endpoint every 2s. Progress, heartbeat and
  // cancellation all come from the server; nothing is faked locally.
  const generationActive =
    generating ||
    document?.generationStatus === "GENERATING" ||
    liveStatus?.active === true;

  useEffect(() => {
    if (!generationActive) return;
    let stopped = false;
    const tick = async () => {
      try {
        const res = await fetch(
          `/api/application/document/generation-status?documentId=${documentId}&studentId=${studentId}`,
          { cache: "no-store" },
        );
        if (!res.ok || stopped) return;
        const data = await res.json();
        // Backend run status is authoritative. decidePollAction only
        // ignores FAILED/CANCELLED payloads provably belonging to a
        // previous run — COMPLETED can never be suppressed.
        const decision = decidePollAction({
          status: data.status,
          generationId: data.generationId,
          startedAt: data.startedAt,
          generating,
          liveGenerationId: liveStatus?.generationId,
          lastSubmitAt: lastSubmitAtRef.current,
        });
        if (!decision.updateLive) return;
        setLiveStatus(data);
        if (decision.clearError) setGenerationError("");
        if (decision.clearGenerating) setGenerating(false);
        if (decision.refreshDocument) {
          await loadDocument();
        }
      } catch { /* transient poll error — keep polling */ }
    };
    tick();
    const iv = setInterval(tick, 2000);
    return () => { stopped = true; clearInterval(iv); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [generationActive, documentId, studentId]);

  // Single-flight submitter — a second click while a request is in
  // flight returns the same promise; no duplicate POST can fire.
  const submitGenerate = useMemo(
    () => createSingleFlightSubmitter(requestGenerate),
    [],
  );
  // Timestamp of the current submit — lets the poll ignore terminal
  // statuses belonging to a previous run.
  const lastSubmitAtRef = useRef(0);

  async function handleGenerate() {
    lastSubmitAtRef.current = Date.now();
    setGenerating(true);
    setGenerationError("");
    setGenerationBlockReasons([]);
    setGenerationResult(null);
    setLiveStatus(null);

    try {
      const res = await submitGenerate({ studentId, applicationId, documentId });
      const data = res.data;
      if (data.status === "cancelled") {
        await loadDocument();
        return;
      }
      if (data.status === "started" || isTransportFailure(res.status, data)) {
        // 202 — run accepted; the pipeline continues server-side and the
        // status poll tracks it to terminal. A body-less proxy 502/504
        // is treated the same: the run may well be alive.
        await loadDocument();
        return;
      }
      if (data.status === "recovering") {
        // Provider work still in flight — the run is RECOVERING and the
        // status poll auto-resumes it. Reload keeps generationActive on.
        await loadDocument();
        return;
      }
      if (!res.ok) {
        // 409 — a real generation is already active. Reconcile with it:
        // load the run state; the poll resumes live progress. Never
        // show "Generation failed" when generation is actually running.
        if (data.error === "GENERATION_ALREADY_IN_PROGRESS") {
          await loadDocument();
          return;
        }
        // Surface structured blocking reasons so the consultant knows
        // exactly what to fix, not just "generation is blocked".
        if (data.error === "GENERATION_BLOCKED" && Array.isArray(data.blockReasons)) {
          setGenerationBlockReasons(data.blockReasons);
        } else {
          setGenerationBlockReasons([]);
        }
        setGenerationError(data.error === "PROVIDER_INVALID_REQUEST"
          ? "We couldn't start this generation because of a configuration error."
          : (data.message || data.error || "Generation failed"));
        return;
      }
      setGenerationResult(data as any);
      await loadDocument();
    } catch (err: any) {
      // A client-side abort/timeout only means this HTTP request ended —
      // the server-side run continues and the status poll reconciles it.
      // Don't surface a scary "failed" for a request that may have won.
      if (err?.name !== "AbortError" && err?.name !== "TimeoutError") {
        setGenerationError(err?.message || "Generation failed");
      } else {
        // Refresh the document row — if the run is active, the doc shows
        // GENERATING and the status poll keeps reconciling to terminal.
        await loadDocument();
      }
    } finally {
      setGenerating(false);
    }
  }

  async function handleCancelGeneration() {
    setCancelling(true);
    setGenerationError("");
    try {
      await fetch("/api/application/document/generation/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ studentId, applicationId, documentId }),
      });
      // The status poll picks up CANCEL_REQUESTED → CANCELLED.
    } catch {
      setGenerationError("Cancellation request failed — try again.");
    } finally {
      setCancelling(false);
    }
  }

  const wordCount = useMemo(() => countWords(editorContent), [editorContent]);
  const charCount = editorContent.length;

  // Non-blocking approval warnings — inform the consultant, never block.
  const approvalWarnings = useMemo(() => {
    const w: string[] = [];
    if (document?.wordMin && wordCount < document.wordMin) {
      w.push(`This document is ${document.wordMin - wordCount} words below the stated minimum.`);
    }
    if (document?.wordMax && wordCount > document.wordMax) {
      w.push(`This document is ${wordCount - document.wordMax} words above the stated maximum.`);
    }
    return w;
  }, [document?.wordMin, document?.wordMax, wordCount]);

  const hasUnsavedChanges = useMemo(() => {
    if (!selectedVersion) return editorContent.trim().length > 0;
    return editorContent !== selectedVersion.content;
  }, [editorContent, selectedVersion]);

  async function handleSaveNewVersion() {
    if (!editorContent.trim()) {
      setSaveError("Content cannot be empty");
      return;
    }
    setSaving(true);
    setSaveError("");
    setSaveSuccess(false);
    try {
      const res = await fetch("/api/application/version", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          studentId,
          applicationId,
          documentId,
          content: editorContent,
          baseVersionId: editorBaseVersionId,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setSaveError(data.error || "Failed to save version");
        return;
      }
      setSaveSuccess(true);
      setTimeout(() => setSaveSuccess(false), 3000);
      await loadDocument();
    } catch (err: any) {
      setSaveError(err?.message || "Failed to save version");
    } finally {
      setSaving(false);
    }
  }

  function handleSelectVersion(v: Version) {
    if (hasUnsavedChanges) {
      if (!window.confirm("You have unsaved changes. Switching versions will discard them. Continue?")) {
        return;
      }
    }
    const resolved = resolveVersionContent(v);
    if (!resolved.ok) { setSaveError(resolved.error); return; }
    setSelectedVersion(v);
    setEditorContent(resolved.content);
    setEditorBaseVersionId(v.id);
    setEditorMode("view");
    setSaveError("");
    setSaveSuccess(false);
    // Always visible feedback — scroll the editor into view.
    editorRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  function handleEditFromVersion(v: Version) {
    if (hasUnsavedChanges) {
      if (!window.confirm("You have unsaved changes. Loading this version will discard them. Continue?")) {
        return;
      }
    }
    const resolved = resolveVersionContent(v);
    if (!resolved.ok) { setSaveError(resolved.error); return; }
    setSelectedVersion(v);
    setEditorContent(resolved.content);
    setEditorBaseVersionId(v.id);
    setEditorMode("edit");
    setSaveError("");
    setSaveSuccess(false);
    editorRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    focusEditor();
  }

  // Single-flight guard — one click = one approval request.
  const approveInFlight = useRef(false);

  async function handleApprove() {
    if (!selectedVersion || approveInFlight.current) return;
    approveInFlight.current = true;
    setApproving(true);
    setApproveError("");
    try {
      const res = await fetch("/api/application/version/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          studentId,
          applicationId,
          documentId,
          versionId: selectedVersion.id,
          overrideWarnings: true,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setApproveError(data.error || "Approval failed");
        return;
      }
      setShowApproveConfirm(false);
      await loadDocument();
    } catch (err: any) {
      setApproveError(err?.message || "Approval failed");
    } finally {
      approveInFlight.current = false;
      setApproving(false);
    }
  }

  async function handleDeleteDocument() {
    setDeletingDoc(true);
    setError("");
    try {
      const res = await fetch("/api/application/document/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ documentId, applicationId, studentId }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || "Failed to delete document.");
      }
      router.push(`/students/${studentId}/applications/${applicationId}`);
    } catch (err: any) {
      setError(err?.message || "Failed to delete document.");
      setConfirmDocDelete(false);
    } finally {
      setDeletingDoc(false);
    }
  }

  async function handleExport(format: "PDF" | "DOCX", mode: "PREVIEW" | "FINAL", explicitVersionId?: string) {
    const versionId = explicitVersionId || selectedVersion?.id;
    if (!versionId) return;
    setExporting(true);
    setExportError("");
    try {
      const res = await fetch("/api/application/document/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          studentId,
          applicationId,
          documentId,
          versionId,
          format,
          mode,
        }),
      });
      if (!res.ok) {
        const data = await res.json();
        setExportError(data.error || "Export failed");
        return;
      }
      const blob = await res.blob();
      const contentDisposition = res.headers.get("Content-Disposition");
      const filenameMatch = contentDisposition?.match(/filename="([^"]+)"/);
      const filename = filenameMatch ? filenameMatch[1] : "export";
      const url = window.URL.createObjectURL(blob);
      const a = window.document.createElement("a");
      a.href = url;
      a.download = filename;
      window.document.body.appendChild(a);
      a.click();
      window.document.body.removeChild(a);
      window.URL.revokeObjectURL(url);
    } catch (err: any) {
      setExportError(err?.message || "Export failed");
    } finally {
      setExporting(false);
    }
  }

  if (loading) {
    return <PageContainer><div className="text-center py-12 text-dvivid-text-secondary text-sm">Loading document...</div></PageContainer>;
  }

  if (error && !document) {
    return (
      <PageContainer>
        <div className="text-center py-12">
          <p className="text-sm text-dvivid-error">{error}</p>
          <Link href={`/students/${studentId}/applications/${applicationId}`} className="mt-4 inline-block text-sm text-dvivid-primary hover:underline">
            ← Back to application
          </Link>
        </div>
      </PageContainer>
    );
  }

  const promptSourceLabel = PROMPT_SOURCE_LABELS[document?.promptSource as keyof typeof PROMPT_SOURCE_LABELS] || document?.promptSource;
  const canGenerate = document?.generationStatus !== "GENERATING" && !generating;
  const isApproved = document?.reviewStatus === "APPROVED";
  const approvedVersion = versions.find(v => v.id === document?.approvedVersionId);
  // Pre-generation readiness — only gate when profile was actually loaded.
  // If the profile fetch failed, let the server decide (it returns 422 with reasons).
  const readiness = profile ? getProfileReadiness(profile, application) : null;
  const readinessBlocked = readiness ? !readiness.canGenerate : false;

  return (
    <PageContainer>
      <WorkflowStepper
        generationStatus={document?.generationStatus}
        reviewStatus={document?.reviewStatus}
      />
      <Breadcrumb items={[
        { label: "Students", href: "/students" },
        { label: student ? `${student.firstName} ${student.lastName}` : "Student", href: `/students/${studentId}` },
        { label: application?.universityName || "Application", href: `/students/${studentId}/applications/${applicationId}` },
        { label: document?.documentTitle || "Document" },
      ]} />

      {/* Document Header */}
      <div className="bg-white border border-dvivid-border rounded-card shadow-card p-7 mb-8">
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div>
            <h1 className="text-page-title text-dvivid-text-primary">{document?.documentTitle}</h1>
            {application && (
              <p className="text-base text-dvivid-text-secondary mt-1.5">
                {application.universityName} · {application.programName} · {application.degree}
              </p>
            )}
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            {(versions.length > 0 || document?.generationStatus === "GENERATED") && (
              <Link
                href={`/students/${studentId}/applications/${applicationId}/documents/${documentId}/writing-review`}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-input text-sm font-medium bg-dvivid-primary-light text-dvivid-primary hover:bg-dvivid-primary hover:text-white transition-colors"
              >
                AI Writing Review →
              </Link>
            )}
            {/* One clear status — never "Generating + Draft" together */}
            {generationActive ? (
              <StatusBadge status="IN_REVIEW" label="Generating" />
            ) : (
              <>
                <StatusBadge status={document?.generationStatus || "NOT_GENERATED"} />
                {/* Draft badge only when a draft actually exists — never
                    unexplained "Failed + Draft" peer statuses. */}
                {(versions.length > 0 || document?.generationStatus === "GENERATED") && (
                  <StatusBadge status={document?.reviewStatus || "DRAFT"} />
                )}
              </>
            )}
          </div>
        </div>
        {approvedVersion && (
          <div className="mt-4 pt-4 border-t border-dvivid-border-light">
            <p className="text-sm text-dvivid-success font-medium">
              ✓ Approved Version {approvedVersion.versionNumber}
            </p>
          </div>
        )}

        {/* Delete document — destructive, explicit confirmation */}
        {!confirmDocDelete ? (
          <div className="mt-4 pt-4 border-t border-dvivid-border-light">
            <button
              onClick={() => setConfirmDocDelete(true)}
              className="text-xs text-dvivid-error/60 hover:text-dvivid-error hover:underline font-medium"
            >
              Delete document
            </button>
          </div>
        ) : (
          <div className="mt-4 pt-4 border-t border-dvivid-border-light">
            <p className="text-sm font-semibold text-dvivid-error mb-1">
              Delete &ldquo;{document?.documentTitle}&rdquo;?
            </p>
            <p className="text-sm text-dvivid-text-secondary mb-3">
              This will permanently delete this document, its generated versions, and its generation history. Other documents and the application will not be affected.
            </p>
            <div className="flex gap-3">
              <button
                onClick={handleDeleteDocument}
                disabled={deletingDoc}
                className="px-4 py-2 text-sm font-medium rounded-input bg-dvivid-error text-white hover:opacity-90 transition-opacity disabled:opacity-50"
              >
                {deletingDoc ? "Deleting..." : "Delete Document"}
              </button>
              <SecondaryButton onClick={() => setConfirmDocDelete(false)}>Cancel</SecondaryButton>
            </div>
          </div>
        )}
      </div>

      {/* Live generation progress — animated, backend-driven */}
      {generationActive && (
        <GenerationProgressCard
          documentTitle={document?.documentTitle}
          status={liveStatus}
          cancelling={cancelling}
          onCancel={handleCancelGeneration}
          onCheckAgain={loadDocument}
        />
      )}

      {/* Cancelled — terminal notice */}
      {!generationActive && liveStatus?.status === "CANCELLED" && (
        <div className="mb-8 p-4 bg-gray-50 border border-dvivid-border rounded-input">
          <p className="text-sm font-medium text-dvivid-text-primary mb-1">Generation cancelled.</p>
          <p className="text-sm text-dvivid-text-secondary">No draft was saved. You can generate again whenever you're ready.</p>
        </div>
      )}

      {/* Failed — single terminal card with clear reason + Try Again.
          The endpoint returns normalized friendly copy — never raw
          stage/provider error strings. Retry resumes from the last
          saved checkpoint; completed paid steps are never re-billed. */}
      {!generationActive && liveStatus?.status === "FAILED" && document?.generationStatus !== "GENERATED" && (
        <div className="mb-8 p-4 bg-dvivid-error-light border border-dvivid-error/20 rounded-input">
          <div className="flex items-center gap-2 mb-1.5">
            <span className={`inline-block px-2 py-0.5 rounded text-[11px] font-semibold ${
              liveStatus.resumable
                ? "bg-dvivid-primary-light text-dvivid-primary"
                : liveStatus.failureAction === "contact_admin"
                  ? "bg-gray-200 text-dvivid-text-secondary"
                  : "bg-dvivid-warning-light text-dvivid-warning"
            }`}>
              {liveStatus.resumable
                ? "Recovering automatically"
                : liveStatus.failureAction === "contact_admin"
                  ? "Administrator action needed"
                  : liveStatus.failureAction === "complete_fields"
                    ? "Information needed"
                    : "Safe to retry"}
            </span>
          </div>
          <p className="text-sm font-medium text-dvivid-error mb-1">
            {liveStatus.failureMessage || "Generation couldn't finish. Your completed work is saved — click Try Again to continue."}
          </p>
          {liveStatus.resumable && (
            <p className="text-sm text-dvivid-text-secondary mb-1">
              The system may still resume on its own — you can also try again yourself.
            </p>
          )}
          {typeof liveStatus.completedStages === "number" && liveStatus.completedStages > 0 && (
            <p className="text-sm text-dvivid-text-secondary mb-1">
              {liveStatus.completedStages} of {liveStatus.totalStages || 6} steps completed — your work has been saved.
            </p>
          )}
          {versions.length > 0 && (
            <p className="text-sm text-dvivid-text-secondary mb-1">An existing draft is available below.</p>
          )}
          <div className="flex items-center gap-3 mt-2">
            {versions.length === 0 && (liveStatus.failureAction ?? "retry") === "retry" && (
              <button
                onClick={handleGenerate}
                disabled={generating}
                className="px-4 py-1.5 text-sm font-medium text-white bg-dvivid-error rounded-input hover:opacity-90 disabled:opacity-50"
              >
                {liveStatus.recoverable ? "Try Again" : "Generate Again"}
              </button>
            )}
            {liveStatus.failureAction === "complete_fields" && (
              <Link
                href={`/students/${studentId}/applications/${applicationId}/intake/missing`}
                className="px-4 py-1.5 text-sm font-medium text-white bg-dvivid-primary rounded-input hover:opacity-90"
              >
                Complete Missing Information
              </Link>
            )}
          </div>
        </div>
      )}

      {/* Generation Section (only if no versions yet) */}
      {versions.length === 0 && !generating && document?.generationStatus !== "GENERATING" && (
        <SectionCard title="Generate Document" description="Generate a first draft using the AI pipeline." className="mb-8">
          {/* Failure messaging lives in the single FAILED card above —
              don't duplicate it here. Show the banner only when the
              terminal card isn't visible (e.g. no live status loaded). */}
          {document?.generationStatus === "FAILED" && liveStatus?.status !== "FAILED" && (
            <div className="mb-4 p-4 bg-dvivid-warning-light border border-dvivid-warning/20 rounded-input">
              <p className="text-sm text-dvivid-warning">
                A previous generation attempt failed. You can try again — if it fails repeatedly,
                check the readiness items below.
              </p>
            </div>
          )}

          {/* Pre-generation readiness */}
          {readiness && (
            readiness.canGenerate ? (
              <div className="mb-4 p-4 bg-dvivid-success-light border border-dvivid-success/20 rounded-input">
                <p className="text-sm font-medium text-dvivid-success mb-1.5">Ready to generate</p>
                <ul className="space-y-1 text-sm text-dvivid-text-secondary">
                  <li>✓ Applicant information</li>
                  <li>✓ Prompt / instructions</li>
                  <li>✓ Requirements</li>
                </ul>
              </div>
            ) : (
              <div className="mb-4 p-4 bg-dvivid-warning-light border border-dvivid-warning/20 rounded-input">
                <p className="text-sm font-medium text-dvivid-warning mb-2">For the strongest result, complete:</p>
                <ul className="space-y-1.5">
                  {readiness.sections
                    .filter(s => !s.optional && s.status !== "complete")
                    .map(s => (
                      <li key={s.slug} className="flex items-center justify-between gap-3 text-sm">
                        <span className="text-dvivid-text-primary">! {s.label} incomplete</span>
                        <Link
                          href={`/students/${studentId}/applications/${applicationId}/intake/missing`}
                          className="text-xs text-dvivid-primary hover:underline whitespace-nowrap"
                        >
                          Complete {s.label} →
                        </Link>
                      </li>
                    ))}
                </ul>
              </div>
            )
          )}

          <PrimaryButton
            onClick={handleGenerate}
            disabled={!canGenerate}
            className="w-full"
          >
            Generate Document
          </PrimaryButton>
          {readinessBlocked && (
            <p className="mt-2 text-xs text-dvivid-text-muted text-center">
              Incomplete intake sections are advisory — generation will still run; only truly
              missing required information is flagged by the server.
            </p>
          )}
          {generationError && (
            <div className="mt-4 p-4 bg-dvivid-error-light border border-dvivid-error/20 rounded-input">
              <p className="text-sm text-dvivid-error font-medium">We couldn't generate the document.</p>
              {generationBlockReasons.length > 0 ? (
                <ul className="mt-2 space-y-1.5">
                  {generationBlockReasons.map((r, i) => (
                    <li key={i} className="text-sm text-dvivid-error flex items-center justify-between gap-3">
                      <span>{humanizeBlockReason(r)}</span>
                      <Link
                        href={`/students/${studentId}/applications/${applicationId}/intake/missing`}
                        className="text-xs text-dvivid-primary hover:underline whitespace-nowrap"
                      >
                        Complete missing information →
                      </Link>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-1 text-sm text-dvivid-error">{generationError}</p>
              )}
            </div>
          )}
        </SectionCard>
      )}

      {/* Generation Result */}
      {generationResult && (
        <SectionCard title={`Generation Result — Version ${generationResult.version.versionNumber}`} className="mb-8">
          <div className="flex items-center gap-6 flex-wrap mb-4">
            <div>
              <p className="text-xs text-dvivid-text-muted uppercase tracking-wide">Words</p>
              <p className="text-sm font-medium text-dvivid-text-primary mt-1">{generationResult.version.wordCount}</p>
            </div>
            {generationResult.version.factReview && (
              <div>
                <p className="text-xs text-dvivid-text-muted uppercase tracking-wide">Fact check</p>
                <p className="text-sm font-medium text-dvivid-text-primary mt-1">
                  {generationResult.version.factReview.overallPass ? "✓ Passed" : "⚠ Needs review"} — invented: {generationResult.version.factReview.totalInventedFacts || 0}, altered: {generationResult.version.factReview.totalAlteredFacts || 0}
                </p>
              </div>
            )}
          </div>
          {Array.isArray((generationResult as any).warnings) && (generationResult as any).warnings.length > 0 && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 mb-4">
              <p className="text-xs font-semibold text-amber-800 uppercase tracking-wide mb-1">Completed with warnings — review before use</p>
              <ul className="list-disc list-inside space-y-0.5">
                {(generationResult as any).warnings.slice(0, 8).map((w: any, i: number) => (
                  <li key={i} className="text-xs text-amber-800"><span className="font-mono">{w.code}</span> — {String(w.message).slice(0, 200)}</li>
                ))}
              </ul>
            </div>
          )}
          <details className="group">
            <summary className="text-xs text-dvivid-text-muted cursor-pointer list-none flex items-center gap-1.5">
              <span className="group-open:rotate-90 transition-transform inline-block">▸</span> View details (model, cost)
            </summary>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mt-3 pt-3 border-t border-dvivid-border-light">
              <div>
                <p className="text-xs text-dvivid-text-muted uppercase tracking-wide">Model</p>
                <p className="text-sm font-medium text-dvivid-text-primary mt-1">{generationResult.version.model}</p>
              </div>
              <div>
                <p className="text-xs text-dvivid-text-muted uppercase tracking-wide">Cost USD</p>
                <p className="text-sm font-medium text-dvivid-text-primary mt-1">${generationResult.version.costUsd?.toFixed(4) || "—"}</p>
              </div>
              <div>
                <p className="text-xs text-dvivid-text-muted uppercase tracking-wide">Cost INR</p>
                <p className="text-sm font-medium text-dvivid-text-primary mt-1">₹{generationResult.version.costInr?.toFixed(2) || "—"}</p>
              </div>
            </div>
          </details>
        </SectionCard>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Left / Main: Editor */}
        <div className="lg:col-span-2 space-y-6">
          {/* Editor */}
          {versions.length > 0 && (
            <SectionCard
              title={selectedVersion
                ? editorMode === "view"
                  ? `Viewing v${selectedVersion.versionNumber} (read-only)`
                  : `Editor (editing from v${selectedVersion.versionNumber})`
                : "Editor"}
              action={
                <div className="flex items-center gap-3 text-sm">
                  <span className="text-dvivid-text-muted">
                    {wordCount}{document?.wordMax ? ` / ${document.wordMax}` : ""} words
                  </span>
                  {hasUnsavedChanges && (
                    <span className="px-2 py-0.5 bg-dvivid-warning-light text-dvivid-warning text-xs font-medium rounded-full">
                      Unsaved
                    </span>
                  )}
                </div>
              }
            >
              {/* Word limit warnings — advisory only, never block approval */}
              {document?.wordMax && wordCount > document.wordMax && (
                <div className="mb-3 p-3 bg-dvivid-warning-light border border-dvivid-warning/20 rounded-input text-sm text-dvivid-warning">
                  ⚠ {wordCount} words — {wordCount - document.wordMax} above the recommended maximum of {document.wordMax}.
                </div>
              )}
              {document?.wordMin && wordCount < document.wordMin && (
                <div className="mb-3 p-3 bg-dvivid-warning-light border border-dvivid-warning/20 rounded-input text-sm text-dvivid-warning">
                  ⚠ {wordCount} words — {document.wordMin - wordCount} below the recommended minimum of {document.wordMin}.
                </div>
              )}

              {editorMode === "view" && selectedVersion && (
                <div className="mb-3 p-3 bg-gray-50 border border-dvivid-border-light rounded-input flex items-center justify-between">
                  <p className="text-sm text-dvivid-text-secondary">
                    Viewing v{selectedVersion.versionNumber} — read-only.
                  </p>
                  <button
                    onClick={() => { setEditorMode("edit"); setTimeout(focusEditor, 0); }}
                    className="text-sm text-dvivid-primary font-medium hover:underline"
                  >
                    Switch to edit
                  </button>
                </div>
              )}
              <div ref={editorRef}>
                <DocumentRichEditor
                  content={editorContent}
                  onChange={setEditorContent}
                  readOnly={editorMode === "view"}
                  placeholder="Edit document content..."
                  documentId={documentId}
                />
              </div>

              <div className="mt-4 flex items-center gap-3 flex-wrap">
                {/* Single primary CTA per state:
                    unsaved changes → Save Changes
                    saved & unapproved → Approve (below)
                    approved → Downloads (export card) */}
                {hasUnsavedChanges || saving ? (
                  <PrimaryButton onClick={handleSaveNewVersion} disabled={saving || !editorContent.trim()}>
                    {saving ? "Saving..." : "Save Changes"}
                  </PrimaryButton>
                ) : (
                  <SecondaryButton onClick={handleSaveNewVersion} disabled={saving || !editorContent.trim()}>
                    Save as New Version
                  </SecondaryButton>
                )}
                {document?.generationStatus !== "GENERATING" && (
                  <SecondaryButton onClick={handleGenerate} disabled={generating}>
                    {generating ? "Generating..." : "Regenerate"}
                  </SecondaryButton>
                )}
                {saveSuccess && <span className="text-sm text-dvivid-success font-medium">✓ Saved</span>}
                {saveError && <span className="text-sm text-dvivid-error">{saveError}</span>}
              </div>
              {generationError && (
                <div className="mt-3 p-3 bg-dvivid-error-light border border-dvivid-error/20 rounded-input">
                  <p className="text-sm text-dvivid-error font-medium">We couldn't generate the document.</p>
                  {generationBlockReasons.length > 0 ? (
                    <ul className="mt-1.5 space-y-1">
                      {generationBlockReasons.map((r, i) => (
                        <li key={i} className="text-sm text-dvivid-error">{humanizeBlockReason(r)}</li>
                      ))}
                    </ul>
                  ) : (
                    <p className="mt-1 text-sm text-dvivid-error">{generationError}</p>
                  )}
                </div>
              )}

              {/* Approval section */}
              <div className="mt-6 pt-6 border-t border-dvivid-border-light">
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <p className="text-sm font-medium text-dvivid-text-primary">
                      Approve Version {selectedVersion?.versionNumber}
                    </p>
                    <p className="text-sm text-dvivid-text-muted mt-1">
                      {isApproved && approvedVersion?.id === selectedVersion?.id
                        ? "This version is currently approved."
                        : "Mark this version as the final approved document."}
                    </p>
                  </div>
                  {(!isApproved || approvedVersion?.id !== selectedVersion?.id) && (
                    <PrimaryButton onClick={() => setShowApproveConfirm(true)} disabled={hasUnsavedChanges}>
                      {approvalWarnings.length > 0 ? "Approve Anyway" : "Approve Document"}
                    </PrimaryButton>
                  )}
                  {hasUnsavedChanges && (
                    <p className="text-xs text-dvivid-text-muted mt-1">Save your changes before approving.</p>
                  )}
                </div>
                {approveError && <p className="mt-2 text-sm text-dvivid-error">{approveError}</p>}
              </div>
            </SectionCard>
          )}

          {/* Version History */}
          {versions.length > 0 && (
            <SectionCard title={`Version History (${versions.length})`}>
              <div className="space-y-3">
                {[...versions].reverse().map(v => {
                  const vWords = countWords(v.content);
                  const isThisApproved = v.id === document?.approvedVersionId;
                  const isCurrent = v.id === document?.currentVersionId;
                  return (
                    <div
                      key={v.id}
                      className={`border rounded-input p-4 transition-colors ${
                        selectedVersion?.id === v.id
                          ? "border-dvivid-primary bg-dvivid-primary-light"
                          : "border-dvivid-border-light hover:border-dvivid-primary-border"
                      }`}
                    >
                      <div className="flex items-center justify-between mb-2">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="px-2 py-0.5 bg-dvivid-primary-light text-dvivid-primary text-xs font-medium rounded-full">
                            v{v.versionNumber}
                          </span>
                          <span className="px-2 py-0.5 bg-gray-100 text-dvivid-text-secondary text-xs font-medium rounded-full capitalize">
                            {v.createdByType.replace(/_/g, " ").toLowerCase()}
                          </span>
                          {isThisApproved && <StatusBadge status="APPROVED" />}
                          {isCurrent && !isThisApproved && <StatusBadge status="IN_REVIEW" label="Current" />}
                          {v.model && <span className="text-xs text-dvivid-text-muted">{v.model}</span>}
                          {v.costUsd != null && <span className="text-xs text-dvivid-text-muted">${v.costUsd.toFixed(4)}</span>}
                        </div>
                        <span className="text-xs text-dvivid-text-muted">
                          {new Date(v.createdAt).toLocaleString()}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex-1 min-w-0">
                          <p className="text-xs text-dvivid-text-muted">{vWords} words</p>
                          <p className="text-sm text-dvivid-text-primary line-clamp-2 whitespace-pre-wrap mt-1">
                            {v.content.substring(0, 150)}{v.content.length > 150 ? "..." : ""}
                          </p>
                        </div>
                        <div className="flex gap-2 flex-shrink-0">
                          <button
                            onClick={() => handleSelectVersion(v)}
                            className="px-3 py-1.5 text-xs text-dvivid-primary border border-dvivid-primary/30 rounded-button hover:bg-dvivid-primary-light transition-colors"
                          >
                            View
                          </button>
                          <button
                            onClick={() => handleEditFromVersion(v)}
                            className="px-3 py-1.5 text-xs text-dvivid-primary border border-dvivid-primary/30 rounded-button hover:bg-dvivid-primary-light transition-colors"
                          >
                            Edit from here
                          </button>
                          {!isThisApproved && (
                            <button
                              onClick={() => { handleSelectVersion(v); setShowApproveConfirm(true); }}
                              className="px-3 py-1.5 text-xs text-dvivid-success border border-dvivid-success/30 rounded-button hover:bg-dvivid-success-light transition-colors"
                            >
                              Approve
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </SectionCard>
          )}
        </div>

        {/* Right Sidebar: Prompt & Instructions + Export */}
        <div className="space-y-6">
          {/* Prompt & Instructions */}
          <SectionCard
            title="Prompt & Instructions"
            action={
              <button
                onClick={() => setPromptExpanded(!promptExpanded)}
                className="text-dvivid-text-muted hover:text-dvivid-text-primary text-sm"
              >
                {promptExpanded ? "▼" : "▶"}
              </button>
            }
          >
            {promptExpanded && (
              <div className="space-y-4">
                <div className="bg-dvivid-surface-alt border border-dvivid-border-light rounded-input p-4">
                  <p className="text-xs text-dvivid-text-muted mb-1">Source: {promptSourceLabel}</p>
                  <p className="text-sm text-dvivid-text-primary whitespace-pre-wrap">{resolvedReqs?.promptText ?? document?.promptText}</p>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  {([
                    ["Word Min", "wordMin"],
                    ["Word Max", "wordMax"],
                    ["Character Limit", "characterLimit"],
                    ["Page Limit", "pageLimit"],
                  ] as const).map(([label, field]) => {
                    const value = resolvedReqs?.[field];
                    const source = resolvedReqs?.fieldSources?.[field];
                    return (
                      <div key={field}>
                        <p className="text-xs text-dvivid-text-muted">{label}</p>
                        <p className="text-sm font-medium text-dvivid-text-primary mt-0.5">{value ?? "—"}</p>
                        {value !== undefined && source && (
                          <p className="text-[11px] text-dvivid-text-muted mt-0.5">{REQUIREMENT_SOURCE_LABELS[source]}</p>
                        )}
                      </div>
                    );
                  })}
                </div>
                {document?.specialInstructions && (
                  <div>
                    <p className="text-xs font-medium text-dvivid-text-muted mb-1">Special Instructions</p>
                    <p className="text-sm text-dvivid-text-primary whitespace-pre-wrap">{document.specialInstructions}</p>
                  </div>
                )}
                {document?.facultyInstructions && (
                  <div>
                    <p className="text-xs font-medium text-dvivid-text-muted mb-1">Faculty / Research Instructions</p>
                    <p className="text-sm text-dvivid-text-primary whitespace-pre-wrap">{document.facultyInstructions}</p>
                  </div>
                )}
                {document?.formattingInstructions && (
                  <div>
                    <p className="text-xs font-medium text-dvivid-text-muted mb-1">Formatting Instructions</p>
                    <p className="text-sm text-dvivid-text-primary whitespace-pre-wrap">{document.formattingInstructions}</p>
                  </div>
                )}
              </div>
            )}
          </SectionCard>

          {/* Export */}
          {versions.length > 0 && selectedVersion && (
            <SectionCard title={`Export (v${selectedVersion.versionNumber})`}>
              <div className="space-y-4">
                {isApproved && approvedVersion && (
                  <div>
                    <p className="text-sm font-medium text-dvivid-success mb-2">
                      Download Approved Document
                    </p>
                    <div className="flex flex-col gap-2">
                      <button
                        onClick={() => handleExport("PDF", "FINAL", approvedVersion.id)}
                        disabled={exporting}
                        className="w-full px-5 py-2.5 bg-dvivid-success text-white rounded-button font-medium text-sm hover:opacity-90 transition-colors disabled:opacity-50"
                      >
                        {exporting ? "Preparing PDF..." : "Download PDF"}
                      </button>
                      <button
                        onClick={() => handleExport("DOCX", "FINAL", approvedVersion.id)}
                        disabled={exporting}
                        className="w-full px-5 py-2.5 bg-dvivid-success text-white rounded-button font-medium text-sm hover:opacity-90 transition-colors disabled:opacity-50"
                      >
                        {exporting ? "Preparing DOCX..." : "Download DOCX"}
                      </button>
                    </div>
                  </div>
                )}
                {!isApproved && (
                  <div>
                    <p className="text-sm text-dvivid-text-muted mb-2">
                      Draft preview (final download requires approval):
                    </p>
                    <div className="flex flex-col gap-2">
                      <SecondaryButton onClick={() => handleExport("PDF", "PREVIEW")} disabled={exporting} className="w-full">
                        {exporting ? "Preparing PDF..." : "Draft PDF"}
                      </SecondaryButton>
                      <SecondaryButton onClick={() => handleExport("DOCX", "PREVIEW")} disabled={exporting} className="w-full">
                        {exporting ? "Preparing DOCX..." : "Draft DOCX"}
                      </SecondaryButton>
                    </div>
                  </div>
                )}
                {exportError && <p className="text-sm text-dvivid-error">{exportError}</p>}
              </div>
            </SectionCard>
          )}
        </div>
      </div>

      {/* Approval Confirmation Modal */}
      {showApproveConfirm && (
        <div className="fixed inset-0 bg-black/30 flex items-center justify-center z-50" onClick={() => !approving && setShowApproveConfirm(false)}>
          <div className="bg-white rounded-card shadow-lg p-7 max-w-md w-full mx-4" onClick={e => e.stopPropagation()}>
            <h3 className="text-card-title text-dvivid-text-primary mb-2">Confirm Approval</h3>
            <p className="text-sm text-dvivid-text-secondary mb-4">
              Approve Version {selectedVersion?.versionNumber} as the final document?
            </p>
            {(document?.wordMin || document?.wordMax) && (
              <p className="text-sm text-dvivid-text-secondary mb-3">
                Current: {wordCount} words
                {document.wordMin ? ` · Recommended minimum: ${document.wordMin}` : ""}
                {document.wordMax ? ` · Recommended maximum: ${document.wordMax}` : ""}
              </p>
            )}
            {approvalWarnings.length > 0 && (
              <div className="mb-4 p-3 bg-dvivid-warning-light border border-dvivid-warning/20 rounded-input">
                {approvalWarnings.map((w, i) => (
                  <p key={i} className="text-sm text-dvivid-warning">⚠ {w}</p>
                ))}
              </div>
            )}
            {approveError && <p className="mb-3 text-sm text-dvivid-error">{approveError}</p>}
            <div className="flex gap-3 justify-end">
              <SecondaryButton onClick={() => { setShowApproveConfirm(false); setApproveError(""); }} disabled={approving}>
                Cancel
              </SecondaryButton>
              <button
                onClick={handleApprove}
                disabled={approving}
                className="px-5 py-2.5 bg-dvivid-success text-white rounded-button font-medium text-sm hover:opacity-90 transition-colors disabled:opacity-50"
              >
                {approving ? "Approving..." : approvalWarnings.length > 0 ? "Approve Anyway" : "Approve"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Page limit note */}
      {document?.pageLimit && (
        <p className="mt-6 text-sm text-dvivid-text-muted text-center">
          Page limit ({document.pageLimit} pages) is validated during final PDF export using actual rendered page count.
        </p>
      )}
    </PageContainer>
  );
}
