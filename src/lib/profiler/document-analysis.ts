// ============================================================
// Smart Profiler — 2-stage document analysis (Phase 1)
// ============================================================
// Stage A: per-file classification + fact extraction (parallel, 3x).
//   .txt / .docx → extracted text sent as input_text
//   .pdf         → sent to the Responses API as input_file
//   images       → sent as input_image (detail: high)
// Stage B: cross-document synthesis with a strict source-of-truth
//   hierarchy producing the editable profile, conflicts, brief,
//   suggested questions and per-file results.
//
// Sensitive government/financial IDs (passport, Aadhaar, PAN, SSN,
// bank accounts) are NEVER extracted — redacted from text payloads
// and forbidden by the extraction schema instructions.

import type OpenAI from "openai";
import type { RequestedDocumentState } from "./autopilot-state";
import type { EnglishSubScores } from "./ielts-calibration";
import { MAX_PROFILER_FILE_BYTES } from "./file-validation";

export const profilerModel = () => process.env.OPENAI_MODEL_PROFILER || "gpt-6.1-sol";
/** Stage A per-file extraction can run on a cheaper/faster model via env; Stage B keeps profilerModel(). */
export const profilerExtractModel = () => process.env.OPENAI_MODEL_PROFILER_EXTRACT || profilerModel();

export interface AnalyzeProgressEvent {
  type: "file_start" | "file_done" | "file_warning" | "synthesizing";
  index?: number;
  fileName?: string;
  classification?: string | null;
  warning?: string;
}
export type AnalyzeProgress = (event: AnalyzeProgressEvent) => void;

const STAGE_A_MODEL_TOKENS = 4000;
const STAGE_B_MODEL_TOKENS = 8000;
const ANALYZE_CONCURRENCY = 3;
const MAX_TEXT_CHARS = 60_000;
/** Budgets keep the whole request inside nginx's 300s proxy timeout. */
export const STAGE_A_BUDGET_MS = 200_000;
export const STAGE_B_TIMEOUT_MS = 180_000;
const CALL_TIMEOUT_MS = 90_000;

// ---------- types ----------

export const DOCUMENT_TYPES = [
  "TRANSCRIPT", "MARKSHEET", "DEGREE_CERTIFICATE", "RESUME",
  "EXPERIENCE_LETTER", "INTERNSHIP_LETTER", "IELTS_OR_ENGLISH_TEST",
  "OTHER_TEST_SCORE", "CERTIFICATE_OR_AWARD", "ADMIT_OR_PROGRAM_INFO", "OTHER",
] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

export interface FileExtraction {
  documentType: DocumentType;
  /** Full name of the person the document belongs to, when printed on it. */
  candidateName?: string | null;
  institutionOrIssuer?: string | null;
  summary: string;
  education: any[];
  workExperience: any[];
  projects: any[];
  testScores: any[];
  certifications: any[];
  achievements: any[];
  englishTest: EnglishSubScores | null;
}

export interface FileResult {
  fileName: string;
  documentType: DocumentType | null;
  status: "ok" | "warning" | "failed";
  warning?: string;
  extraction?: FileExtraction;
}

export interface ProfileConflict {
  field: string;
  chosenValue: string;
  chosenSource: string;
  alternatives: { value: string; source: string }[];
  reason: string;
}

export interface SuggestedQuestionShape {
  prompt: string;
  helperText?: string | null;
  category: string;
  required: boolean;
}

export interface AnalysisSynthesis {
  candidateProfile: any;
  conflicts: ProfileConflict[];
  profileBrief: {
    executiveSummary: string;
    strengths: { title: string; detail: string }[];
    gapsAndRisks: { title: string; detail: string; mitigation: string }[];
    recommendedSopAngle: { openingHook: string; narrativeArc: string; careerGoals: string };
  };
  suggestedQuestions: SuggestedQuestionShape[];
  /** Official verification documents genuinely missing from the upload set (≤4). */
  requestedDocuments?: { label: string; reason: string; targetsGapTitle: string | null }[];
}

// ---------- PII redaction ----------

const PII_PATTERNS: RegExp[] = [
  /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g,                    // Aadhaar
  /\b[A-Z]{5}\d{4}[A-Z]\b/g,                            // PAN
  /\b[A-Z][0-9]{7}\b/g,                                 // Indian passport
  /\b\d{3}-\d{2}-\d{4}\b/g,                             // SSN
  /\b\d{9,18}\b/g,                                      // bank account-like
];
export function redactSensitiveIds(text: string): string {
  let out = text;
  for (const re of PII_PATTERNS) out = out.replace(re, "[REDACTED-ID]");
  return out;
}

// ---------- text extraction ----------

export async function extractDocxText(buffer: Buffer): Promise<string> {
  const mammoth = (await import("mammoth")).default;
  const res = await mammoth.extractRawText({ buffer });
  return (res.value ?? "").trim();
}

// ---------- Stage A schema ----------

// Strict Structured Outputs: every object closed, every key required,
// optional values expressed as nullable.
const NS = { anyOf: [{ type: "string" }, { type: "null" }] };
const closed = (fields: string[]) => ({
  type: "array",
  items: {
    type: "object", additionalProperties: false, required: fields,
    properties: Object.fromEntries(fields.map((f) => [f, NS])),
  },
});
const EDUCATION_ARRAY = closed(["degree", "institution", "field", "startYear", "endYear", "score", "scoreType", "source"]);
const WORK_ARRAY = closed(["title", "organization", "startDate", "endDate", "description", "source"]);
const PROJECT_ARRAY = closed(["name", "role", "technologies", "description", "source"]);
const TEST_ARRAY = closed(["test", "score", "date", "source"]);
const NAMED_ARRAY = closed(["name", "detail", "source"]);

export const STAGE_A_SCHEMA = {
  name: "profiler_stage_a",
  strict: true,
  schema: {
    type: "object", additionalProperties: false,
    required: ["documentType", "candidateName", "summary", "education", "workExperience", "projects",
      "testScores", "certifications", "achievements", "englishTest"],
    properties: {
      documentType: { type: "string", enum: [...DOCUMENT_TYPES] },
      candidateName: NS,
      summary: { type: "string" },
      education: EDUCATION_ARRAY,
      workExperience: WORK_ARRAY,
      projects: PROJECT_ARRAY,
      testScores: TEST_ARRAY,
      certifications: NAMED_ARRAY,
      achievements: NAMED_ARRAY,
      englishTest: {
        anyOf: [
          { type: "null" },
          {
            type: "object", additionalProperties: false,
            required: ["test", "listening", "reading", "writing", "speaking", "overall", "production", "cefr", "scale"],
            properties: {
              test: { type: "string", enum: ["IELTS", "TOEFL", "PTE", "DUOLINGO", "CAMBRIDGE", "OET", "CELPIP", "CEFR", "OTHER"] },
              listening: { anyOf: [{ type: "number" }, { type: "null" }] },
              reading: { anyOf: [{ type: "number" }, { type: "null" }] },
              writing: { anyOf: [{ type: "number" }, { type: "null" }] },
              speaking: { anyOf: [{ type: "number" }, { type: "null" }] },
              overall: { anyOf: [{ type: "number" }, { type: "null" }] },
              production: { anyOf: [{ type: "number" }, { type: "null" }] },
              cefr: { anyOf: [{ type: "string" }, { type: "null" }] },
              scale: { anyOf: [{ type: "string" }, { type: "null" }] },
            },
          },
        ],
      },
    },
  },
} as const;

// ---------- Stage B schema ----------

export const STAGE_B_SCHEMA = {
  name: "profiler_stage_b",
  strict: true,
  schema: {
    type: "object", additionalProperties: false,
    required: ["candidateProfile", "conflicts", "profileBrief", "suggestedQuestions", "requestedDocuments"],
    properties: {
      candidateProfile: {
        type: "object", additionalProperties: false,
        required: ["name", "email", "phone", "education", "workExperience", "projects",
          "testScores", "certifications", "achievements", "detectedTargetProgram"],
        properties: {
          name: { type: "string" },
          email: { anyOf: [{ type: "string" }, { type: "null" }] },
          phone: { anyOf: [{ type: "string" }, { type: "null" }] },
          education: EDUCATION_ARRAY,
          workExperience: WORK_ARRAY,
          projects: PROJECT_ARRAY,
          testScores: TEST_ARRAY,
          certifications: NAMED_ARRAY,
          achievements: NAMED_ARRAY,
          detectedTargetProgram: { anyOf: [{ type: "string" }, { type: "null" }] },
        },
      },
      conflicts: {
        type: "array",
        items: {
          type: "object", additionalProperties: false,
          required: ["field", "chosenValue", "chosenSource", "alternatives", "reason"],
          properties: {
            field: { type: "string" },
            chosenValue: { type: "string" },
            chosenSource: { type: "string" },
            alternatives: {
              type: "array",
              items: {
                type: "object", additionalProperties: false, required: ["value", "source"],
                properties: { value: { type: "string" }, source: { type: "string" } },
              },
            },
            reason: { type: "string" },
          },
        },
      },
      profileBrief: {
        type: "object", additionalProperties: false,
        required: ["executiveSummary", "strengths", "gapsAndRisks", "recommendedSopAngle"],
        properties: {
          executiveSummary: { type: "string" },
          strengths: {
            type: "array",
            items: {
              type: "object", additionalProperties: false, required: ["title", "detail"],
              properties: { title: { type: "string" }, detail: { type: "string" } },
            },
          },
          gapsAndRisks: {
            type: "array",
            items: {
              type: "object", additionalProperties: false, required: ["title", "detail", "mitigation"],
              properties: {
                title: { type: "string" }, detail: { type: "string" }, mitigation: { type: "string" },
              },
            },
          },
          recommendedSopAngle: {
            type: "object", additionalProperties: false,
            required: ["openingHook", "narrativeArc", "careerGoals"],
            properties: {
              openingHook: { type: "string" },
              narrativeArc: { type: "string" },
              careerGoals: { type: "string" },
            },
          },
        },
      },
      suggestedQuestions: {
        type: "array",
        items: {
          type: "object", additionalProperties: false,
          required: ["prompt", "helperText", "category", "required"],
          properties: {
            prompt: { type: "string" },
            helperText: { anyOf: [{ type: "string" }, { type: "null" }] },
            category: { type: "string" },
            required: { type: "boolean" },
          },
        },
      },
      requestedDocuments: {
        type: "array",
        items: {
          type: "object", additionalProperties: false,
          required: ["label", "reason", "targetsGapTitle"],
          properties: {
            label: { type: "string" },
            reason: { type: "string" },
            targetsGapTitle: { anyOf: [{ type: "string" }, { type: "null" }] },
          },
        },
      },
    },
  },
} as const;

// ---------- prompts ----------

const STAGE_A_SYSTEM = `You extract verifiable facts from a single student document for an admissions profile.

Classify the documentType, then extract ONLY facts visible in the document. Never invent data.

Rules:
- Fill every field; use null when the document doesn't show it. Set "source" to the file name.
- englishTest: fill ONLY for English proficiency score reports — IELTS (0–9), TOEFL iBT on EITHER the new 1.0–6.0 scale or the legacy 0–120 scale, PTE Academic (10–90), Duolingo English Test (10–160), Cambridge (140–230), OET or CELPIP — with the exact numeric sub-scores shown. Never convert, rescale or invent scores.
- For TOEFL put the report's printed scale in "scale" (e.g. "1-6" or "0-120"); for Duolingo put the Production sub-score in "production"; for a stated CEFR level (A1–C2) put it in "cefr".
- candidateName: the full name of the person this document belongs to when it is printed on it (certificate/transcript header, resume, test report); null when not shown.
- NEVER extract government or financial identifiers (passport numbers, Aadhaar, PAN, SSN, bank accounts) — omit them entirely.
- summary: one sentence describing what this document is.`;

const STAGE_B_SYSTEM = `You synthesize one admissions candidate profile from per-file extractions.

SOURCE-OF-TRUTH HIERARCHY (apply to every disagreement):
1. Official Transcript / Degree Certificate > Resume
2. Official Experience / Relieving Letter > Resume
3. Official IELTS / test report > Resume claims
For every resolved disagreement add a conflicts[] entry {field, chosenValue, chosenSource, alternatives, reason}.

- Never fabricate missing totals across partial semester marksheets — list the semesters present and flag that the cumulative CGPA is missing.
- profileBrief: honest executiveSummary; strengths[] cards; gapsAndRisks[] each with practical mitigation advice; recommendedSopAngle {openingHook, narrativeArc, careerGoals}.
- suggestedQuestions: between 4 and 7 short, student-friendly questions. Combine core SOP prompts (motivation for the field, why this program/university, short & long-term goals) with targeted questions triggered by specific findings (e.g. a timeline gap, their personal role in a standout project, a field switch). Category should describe the intent (Motivation, Goals, Gap Explanation, Project Depth, etc.).
- For every suggestedQuestions item set "required": true ONLY when the question is essential to a strong, admissions-ready SOP (typically 3–5 of the 4–7): always required are Motivation (why this field), Program Fit (why this program/university), Goals (short- and long-term career goals), and any critical Gap Explanation, Field Switch or Academic Risk question triggered by the documents. Set required: false for secondary/supporting questions (extra project deep-dives beyond the primary project, optional links/repos, nice-to-have background) so students are not overwhelmed.
- requestedDocuments: at most 4 OFFICIAL verification documents that are genuinely missing from the upload set and would let the SOP state a fact with confidence — e.g. "Official Experience / Internship Letter", "Original Class XII Marksheet", "Official Final Transcript / Consolidated Marksheet", "Official English Test Scorecard". label = short document name; reason = one friendly line telling the student why it helps (e.g. "Helps verify your exact work dates for the SOP"); targetsGapTitle = the matching gapsAndRisks title or null. Return an empty array when nothing important is missing. NEVER request passports, Aadhaar, PAN, SSN or any government ID, bank statements, salary slips, tax returns or any financial record.`;

const STAGE_B_MERGE_SYSTEM = `You are merging NEW documents into an EXISTING admissions candidate profile.

You receive the current verified candidateProfile (with existingPerFileResults summarizing earlier files) plus extractions from newly uploaded documents. Produce the UPDATED full profile.

SOURCE-OF-TRUTH HIERARCHY (apply to every disagreement):
1. NEW Official Transcript / Degree Certificate > Resume and earlier non-official values
2. NEW Official Experience / Relieving Letter > Resume
3. NEW Official IELTS / test report > Resume claims or earlier unverified scores
- New official documents OVERRIDE earlier resume-only dates, grades, designations and test scores. For every resolved disagreement add a conflicts[] entry {field, chosenValue, chosenSource, alternatives, reason}.
- Remove gaps from gapsAndRisks that the new documents now resolve, and add new genuine risks discovered.

Rules:
- Never fabricate missing totals across partial semester marksheets — list the semesters present and flag that the cumulative CGPA is missing.
- Preserve correct existing facts; only change values the new documents contradict or improve.
- profileBrief: fully refreshed executiveSummary; strengths[] cards; gapsAndRisks[] each with practical mitigation advice (drop resolved gaps); recommendedSopAngle {openingHook, narrativeArc, careerGoals}.
- suggestedQuestions: ONLY NEW questions triggered by findings in the NEW documents (newly discovered gaps, credentials to explain, new roles/projects to deepen). Do NOT restate existing questions — return an empty array if the new docs raise nothing new. Category should describe the intent (Motivation, Goals, Gap Explanation, Project Depth, etc.).
- Set "required": true ONLY if the new documents exposed a newly discovered critical gap, conflict or field switch that must be explained in the SOP; otherwise mark the follow-up required: false.
- requestedDocuments: official verification documents STILL missing after these new files (at most 4, same rules — never government IDs or financial records); empty array when nothing important is missing.`;

// ---------- OpenAI call ----------

export interface AnalyzeUsage { inputTokens: number; outputTokens: number; }

interface CallResult<T> { data: T | null; refusal: boolean; usage: AnalyzeUsage; }

async function callResponses<T>(opts: {
  client: OpenAI;
  model: string;
  system: string;
  content: any[];
  schema: any;
  maxTokens: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<CallResult<T>> {
  const usage: AnalyzeUsage = { inputTokens: 0, outputTokens: 0 };
  // One retry on transient failures (timeouts, network blips, 5xx) — they are
  // by far the most common cause of an otherwise-dead analysis run. The outer
  // stage budget still bounds total time; an aborted signal never retries.
  // A 429 that means "wallet empty" is not transient — retrying it only
  // burns the stage budget and hands the counselor a dead error later.
  const quotaExhausted = (e: any): boolean =>
    /credit_balance_exhausted|insufficient_quota/.test(
      `${e?.code ?? ""} ${e?.type ?? ""} ${e?.error?.code ?? ""} ${e?.error?.type ?? ""} ${e?.message ?? ""}`.toLowerCase());
  const retryable = (e: any): boolean =>
    !opts.signal?.aborted
    && !quotaExhausted(e)
    && /timeout|timed out|abort|econn|enotfound|eai_again|fetch failed|socket|connreset|429|^5\d\d/.test(
      `${e?.name ?? ""} ${e?.message ?? ""} ${e?.status ?? e?.code ?? ""}`.toLowerCase());
  let res: any;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await (opts.client as any).responses.create({
        model: opts.model,
        input: [
          { role: "system", content: [{ type: "input_text", text: opts.system }] },
          { role: "user", content: opts.content },
        ],
        text: { format: { type: "json_schema", name: opts.schema.name, strict: true, schema: opts.schema.schema } },
        max_output_tokens: opts.maxTokens,
      }, { signal: opts.signal, timeout: opts.timeoutMs ?? CALL_TIMEOUT_MS, maxRetries: 0 });
      break;
    } catch (e: any) {
      if (quotaExhausted(e)) {
        const err: any = new Error(
          "The OpenAI account is out of credits — please notify an admin to top it up, then retry the analysis.");
        err.code = "QUOTA_EXHAUSTED";
        throw err;
      }
      if (attempt === 0 && retryable(e)) {
        await new Promise((r) => setTimeout(r, 1_500));
        continue;
      }
      throw e;
    }
  }

  usage.inputTokens = res?.usage?.input_tokens ?? 0;
  usage.outputTokens = res?.usage?.output_tokens ?? 0;

  if (res?.status === "incomplete" && res?.incomplete_details?.reason === "max_output_tokens") {
    return { data: null, refusal: false, usage };
  }
  // Refusal detection — output item type "refusal" or output_text refusal field.
  const refusal = (res?.output ?? []).some((o: any) => o?.type === "refusal")
    || (res?.output ?? []).some((o: any) => (o?.content ?? []).some((c: any) => c?.type === "refusal"));
  if (refusal) return { data: null, refusal: true, usage };

  const text = res?.output_text ?? "";
  if (!text) return { data: null, refusal: false, usage };
  try {
    return { data: JSON.parse(text) as T, refusal: false, usage };
  } catch {
    return { data: null, refusal: false, usage };
  }
}

// ---------- Stage A: per-file ----------

export type FileKind = "text" | "docx" | "pdf" | "image";

export interface ProfilerUploadFile {
  index: number; fileName: string; mime: string; size: number; buffer: Buffer;
}

/**
 * Cheap pre-AI verdicts — oversized, unsupported or empty files are skipped
 * with a per-file warning instead of burning an API call. Shared by the
 * counselor analyze route and the background counselor-analysis runner.
 */
export function preflightProfilerFiles(files: ProfilerUploadFile[]): {
  warnings: FileResult[]; analyzable: ProfilerUploadFile[];
  warnFor: (f: ProfilerUploadFile) => string | null;
} {
  const warnings: FileResult[] = [];
  const analyzable: ProfilerUploadFile[] = [];
  const warnFor = (f: ProfilerUploadFile): string | null => {
    const declared = fileKind(f.fileName, f.mime);
    if (f.size > MAX_PROFILER_FILE_BYTES) return "File exceeds 10 MB — skipped.";
    if (!declared) return "Unsupported file type — skipped.";
    if (f.buffer.length === 0) return "Empty file — skipped.";
    // Magic-byte parity with the student upload path: binary types must carry
    // their real signature ("text" is exempt — plain text has no magic bytes).
    if (declared !== "text" && magicKind(f.buffer) !== declared) {
      return "File content doesn't match its extension — skipped.";
    }
    return null;
  };
  for (const f of files) {
    const warn = warnFor(f);
    if (warn) warnings.push({ fileName: f.fileName, documentType: null, status: "warning", warning: warn });
    else analyzable.push(f);
  }
  return { warnings, analyzable, warnFor };
}

export function fileKind(fileName: string, mime: string): FileKind | null {
  const ext = fileName.toLowerCase().split(".").pop() ?? "";
  if (ext === "txt" || mime === "text/plain") return "text";
  if (ext === "docx" || mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") return "docx";
  if (ext === "pdf" || mime === "application/pdf") return "pdf";
  if (["jpg", "jpeg", "png", "webp"].includes(ext) || /^image\/(jpeg|png|webp)$/.test(mime)) return "image";
  return null;
}

const MAGIC: [number[], FileKind][] = [
  [[0x25, 0x50, 0x44, 0x46], "pdf"],                                    // %PDF
  [[0x50, 0x4b, 0x03, 0x04], "docx"],                                   // PK zip (docx)
  [[0x89, 0x50, 0x4e, 0x47], "image"],                                  // PNG
  [[0xff, 0xd8, 0xff], "image"],                                        // JPEG
];
export function magicKind(buffer: Buffer): FileKind | null {
  for (const [sig, kind] of MAGIC) {
    if (buffer.length >= sig.length && sig.every((b, i) => buffer[i] === b)) return kind;
  }
  // RIFF is a container — only WEBP files are images (WAV/AVI share the header).
  if (buffer.length >= 12 && buffer[0] === 0x52 && buffer[1] === 0x49
      && buffer[2] === 0x46 && buffer[3] === 0x46
      && buffer.toString("ascii", 8, 12) === "WEBP") return "image";
  // plain text heuristic: no NUL bytes in first 4KB
  if (!buffer.subarray(0, 4096).includes(0)) return "text";
  return null;
}

export async function analyzeSingleFile(opts: {
  fileName: string;
  mime: string;
  buffer: Buffer;
  client: OpenAI;
  model: string;
  signal?: AbortSignal;
}): Promise<{ result: FileResult; usage: AnalyzeUsage }> {
  const { fileName, buffer, client } = opts;
  const empty = { inputTokens: 0, outputTokens: 0 };

  const declared = fileKind(fileName, opts.mime);
  const detected = magicKind(buffer);
  if (!declared || (detected && detected !== declared && !(declared === "docx" && detected === "docx"))) {
    return {
      result: {
        fileName, documentType: null, status: "warning",
        warning: !declared ? "Unsupported file type — skipped." : "File content doesn't match its extension — skipped.",
      },
      usage: empty,
    };
  }

  try {
    let content: any[];
    if (declared === "text" || declared === "docx") {
      const raw = declared === "docx" ? await extractDocxText(buffer) : buffer.toString("utf8");
      const text = redactSensitiveIds(raw).slice(0, MAX_TEXT_CHARS);
      if (!text.trim()) {
        return { result: { fileName, documentType: null, status: "warning", warning: "No readable text found." }, usage: empty };
      }
      content = [{ type: "input_text", text: `FILE NAME: ${fileName}\n\nDOCUMENT TEXT:\n${text}` }];
    } else if (declared === "pdf") {
      content = [{
        type: "input_file",
        filename: fileName,
        file_data: `data:${opts.mime || "application/pdf"};base64,${buffer.toString("base64")}`,
      }];
    } else {
      content = [{
        type: "input_image",
        image_url: `data:${opts.mime || "image/jpeg"};base64,${buffer.toString("base64")}`,
        detail: "high",
      }];
    }

    const res = await callResponses<FileExtraction>({
      client, model: opts.model, system: STAGE_A_SYSTEM, content,
      schema: STAGE_A_SCHEMA, maxTokens: STAGE_A_MODEL_TOKENS, signal: opts.signal,
    });
    if (res.refusal) {
      return { result: { fileName, documentType: null, status: "warning", warning: "The AI declined to read this document — check it isn't sensitive or corrupted." }, usage: res.usage };
    }
    if (!res.data) {
      return { result: { fileName, documentType: null, status: "warning", warning: "Couldn't extract readable content from this file." }, usage: res.usage };
    }
    return {
      result: { fileName, documentType: res.data.documentType, status: "ok", extraction: res.data },
      usage: res.usage,
    };
  } catch (e: any) {
    const timedOut = opts.signal?.aborted || /timeout|timed out|abort/i.test(String(e?.name ?? "") + String(e?.message ?? ""));
    return {
      result: {
        fileName, documentType: null, status: "failed",
        warning: timedOut
          ? "Reading this file took too long — try re-uploading it on its own."
          : "Couldn't read this file — check it isn't password-protected or damaged.",
      },
      usage: empty,
    };
  }
}

/** Run stage A over all files with bounded concurrency. */
export async function analyzeFiles(opts: {
  files: { fileName: string; mime: string; buffer: Buffer }[];
  client: OpenAI;
  model: string;
  signal?: AbortSignal;
  concurrency?: number;
  onProgress?: AnalyzeProgress;
}): Promise<{ results: FileResult[]; usage: AnalyzeUsage }> {
  const results: FileResult[] = new Array(opts.files.length);
  const usage: AnalyzeUsage = { inputTokens: 0, outputTokens: 0 };
  let cursor = 0;
  const worker = async () => {
    while (cursor < opts.files.length && !opts.signal?.aborted) {
      const i = cursor++;
      const f = opts.files[i];
      opts.onProgress?.({ type: "file_start", index: i, fileName: f.fileName });
      const r = await analyzeSingleFile({
        fileName: f.fileName, mime: f.mime, buffer: f.buffer,
        client: opts.client, model: opts.model, signal: opts.signal,
      });
      usage.inputTokens += r.usage.inputTokens;
      usage.outputTokens += r.usage.outputTokens;
      results[i] = r.result;
      opts.onProgress?.({
        type: r.result.status === "ok" ? "file_done" : "file_warning",
        index: i, fileName: f.fileName,
        classification: r.result.documentType,
        warning: r.result.warning,
      });
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(opts.concurrency ?? ANALYZE_CONCURRENCY, opts.files.length) }, worker),
  );
  // Files never started because the time budget ran out.
  opts.files.forEach((f, i) => {
    results[i] ??= {
      fileName: f.fileName, documentType: null, status: "warning",
      warning: "Skipped — the analysis ran out of time. Re-upload this file in a smaller batch.",
    };
  });
  return { results, usage };
}

// ---------- Stage B: synthesis ----------

/**
 * Best-effort candidate name from Stage A extractions — identity-bearing
 * documents (transcript, degree, marksheet) outrank resume/test reports.
 * Lets a failed Stage B still show the applicant's real name.
 */
export function extractedCandidateName(results: FileResult[]): string | null {
  const rank = (t: DocumentType | null): number =>
    t === "TRANSCRIPT" || t === "DEGREE_CERTIFICATE" ? 0
    : t === "MARKSHEET" ? 1
    : t === "RESUME" ? 2
    : t === "IELTS_OR_ENGLISH_TEST" || t === "OTHER_TEST_SCORE" ? 3
    : 4;
  let best: { rank: number; name: string } | null = null;
  for (const r of results) {
    const name = r.extraction?.candidateName?.trim();
    if (r.status !== "ok" || !name) continue;
    const k = rank(r.documentType);
    if (!best || k < best.rank) best = { rank: k, name };
  }
  return best?.name ?? null;
}

export async function synthesizeProfile(opts: {
  fileResults: FileResult[];
  targetUniversity?: string | null;
  targetProgram?: string | null;
  degreeLevel?: string | null;
  client: OpenAI;
  model: string;
  signal?: AbortSignal;
}): Promise<{ synthesis: AnalysisSynthesis | null; refusal: boolean; usage: AnalyzeUsage }> {
  const extracted = opts.fileResults
    .filter((f) => f.status === "ok" && f.extraction)
    .map((f) => ({
      fileName: f.fileName,
      documentType: f.documentType,
      extraction: f.extraction,
    }));
  if (!extracted.length) {
    return { synthesis: null, refusal: false, usage: { inputTokens: 0, outputTokens: 0 } };
  }
  const res = await callResponses<AnalysisSynthesis>({
    client: opts.client, model: opts.model, system: STAGE_B_SYSTEM,
    content: [{
      type: "input_text",
      text: JSON.stringify({
        targetUniversity: opts.targetUniversity ?? null,
        targetProgram: opts.targetProgram ?? null,
        degreeLevel: opts.degreeLevel ?? null,
        documents: extracted,
      }),
    }],
    schema: STAGE_B_SCHEMA, maxTokens: STAGE_B_MODEL_TOKENS, signal: opts.signal,
    timeoutMs: STAGE_B_TIMEOUT_MS,
  });
  return { synthesis: res.data, refusal: res.refusal, usage: res.usage };
}

/**
 * Merge Stage B — synthesize an updated profile from the existing saved
 * candidateProfile + earlier file summaries + NEW extractions. The same
 * strict schema is reused; `suggestedQuestions` in the result contains ONLY
 * newly-triggered questions (deduped by the caller against saved ones).
 */
export async function synthesizeMerge(opts: {
  existingProfile: any;
  existingFileResults: FileResult[];
  existingQuestionPrompts: string[];
  newFileResults: FileResult[];
  client: OpenAI;
  model: string;
  signal?: AbortSignal;
}): Promise<{ synthesis: AnalysisSynthesis | null; refusal: boolean; usage: AnalyzeUsage }> {
  const extracted = opts.newFileResults
    .filter((f) => f.status === "ok" && f.extraction)
    .map((f) => ({
      fileName: f.fileName,
      documentType: f.documentType,
      extraction: f.extraction,
    }));
  if (!extracted.length) {
    return { synthesis: null, refusal: false, usage: { inputTokens: 0, outputTokens: 0 } };
  }
  const res = await callResponses<AnalysisSynthesis>({
    client: opts.client, model: opts.model, system: STAGE_B_MERGE_SYSTEM,
    content: [{
      type: "input_text",
      text: JSON.stringify({
        existingCandidateProfile: opts.existingProfile,
        existingPerFileResults: opts.existingFileResults.map((f) => ({
          fileName: f.fileName, documentType: f.documentType, status: f.status,
        })),
        existingQuestionPrompts: opts.existingQuestionPrompts,
        newDocuments: extracted,
      }),
    }],
    schema: STAGE_B_SCHEMA, maxTokens: STAGE_B_MODEL_TOKENS, signal: opts.signal,
    timeoutMs: STAGE_B_TIMEOUT_MS,
  });
  return { synthesis: res.data, refusal: res.refusal, usage: res.usage };
}

// ---------- required-question safeguard ----------

/**
 * Core-SOP intents that must always be required — matched against a
 * question's category + prompt. Applied only to freshly generated questions
 * during initial synthesis (never re-applied to counselor edits later).
 */
const REQUIRED_QUESTION_RES = [
  /\bmotivat/i, /why (this|the|your chosen) (field|subject|area)/i,
  /interest(ed|ing)? (in|to|for) (this|the) (field|subject|area)/i, /passion for/i,
  /why (this|the|our|that|these) (program|university|college|degree|course)/i,
  /(program|university|college) fit/i,
  /\b(short|long)[-\s]?term\b/i, /career goal/i, /\bgoals?\b/i,
  /future plan/i, /aspiration/i, /where do you see (yourself|your career)/i,
  /\bgap(s)?\b/i, /backlog/i, /field switch/i, /career (switch|pivot|change)/i,
  /switch(ed|ing)? (your )?(field|career|domain)/i,
  /low (grades?|cgpa|gpa|scores?|marks)/i, /academic (risk|decline|struggle|gap)/i,
];

/**
 * Guarantee the core SOP pillars are required even when the model under-marks
 * (e.g. returns required: false for everything). Only ever upgrades
 * required false → true; it never un-marks a question.
 */
export function applySmartRequiredDefaults<T extends { prompt: string; category?: string | null; required: boolean }>(questions: T[]): T[] {
  return questions.map((q) => {
    if (q.required) return q;
    const hay = `${q.category ?? ""} ${q.prompt}`;
    return REQUIRED_QUESTION_RES.some((re) => re.test(hay)) ? { ...q, required: true } : q;
  });
}

// ---------- requested-document sanitizer ----------

export const MAX_REQUESTED_DOCUMENTS = 4;

/** Never ask a student for government IDs or financial records — even if the model does. */
const FORBIDDEN_DOC_RE = /passport|aadha+r|\bpan\b|pan card|\bssn\b|social security|government[\s-]?(issued\s)?id|national id|identity (card|proof)|\bid proof|voter|driv(ing|er'?s) licen[cs]e|birth certificate|bank|financial|finance|income|salary|pay ?slip|tax|\bitr\b|sponsor|affidavit|net worth|loan|credit card|fund/i;

export type RequestedDocument = RequestedDocumentState;

// ---------- suggested-question assembly (shared by counselor + student-first analysis) ----------

export const MIN_PROFILE_QUESTIONS = 4;
export const MAX_PROFILE_QUESTIONS = 7;

export const DEFAULT_PROFILE_QUESTIONS: { prompt: string; helperText: string | null; category: string; required: boolean }[] = [
  { prompt: "What first drew you to this field, and what experience made you sure you want to study it further?", helperText: "A specific moment or project works best.", category: "Motivation", required: true },
  { prompt: "Why did you choose this program and university over others?", helperText: "Mention courses, faculty, labs or location that matter to you.", category: "Program Fit", required: true },
  { prompt: "What do you want to be doing in the first 2–3 years after graduating?", helperText: null, category: "Short-term Goals", required: true },
  { prompt: "Where do you see your career in 5–10 years?", helperText: null, category: "Long-term Goals", required: false },
];

/**
 * Turn Stage B's suggestedQuestions into the final saved list: capped at
 * MAX, topped up to MIN with core defaults, then the deterministic
 * required-question safeguard.
 */
export function buildProfilerQuestions<T extends { id: string; prompt: string; helperText?: string | null; category?: string | null; source: string; required: boolean }>(
  suggested: unknown, makeId: () => string,
): T[] {
  const questions: T[] = (Array.isArray(suggested) ? suggested : [])
    .filter((q: any) => q?.prompt?.trim?.())
    .slice(0, MAX_PROFILE_QUESTIONS)
    .map((q: any) => ({
      id: makeId(),
      prompt: String(q.prompt).trim(),
      helperText: q.helperText ?? null,
      category: q.category || "General",
      source: "ai",
      required: q.required === true,
    } as T));
  for (const d of DEFAULT_PROFILE_QUESTIONS) {
    if (questions.length >= MIN_PROFILE_QUESTIONS) break;
    if (questions.some((q) => q.category === d.category)) continue;
    questions.push({ id: makeId(), ...d, source: "default" } as T);
  }
  return applySmartRequiredDefaults(questions);
}

export function sanitizeRequestedDocuments(raw: unknown): RequestedDocument[] {
  const seen = new Set<string>();
  const out: RequestedDocument[] = [];
  for (const d of Array.isArray(raw) ? raw : []) {
    const label = typeof (d as any)?.label === "string" ? (d as any).label.trim().slice(0, 100) : "";
    const reason = typeof (d as any)?.reason === "string" ? (d as any).reason.trim().slice(0, 200) : "";
    if (!label || FORBIDDEN_DOC_RE.test(`${label} ${reason}`)) continue;
    const key = label.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    if (seen.has(key)) continue;
    seen.add(key);
    const gap = (d as any)?.targetsGapTitle;
    out.push({
      id: `doc-${out.length + 1}`, label, reason: reason || "Helps verify details in your SOP.",
      required: false, targetsGapTitle: typeof gap === "string" && gap.trim() ? gap.trim() : null,
      status: "pending",
    });
    if (out.length >= MAX_REQUESTED_DOCUMENTS) break;
  }
  return out;
}
