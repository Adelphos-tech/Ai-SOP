export const MAX_PROFILER_FILES = 15;
export const MAX_PROFILER_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_PROFILER_TOTAL_BYTES = 35 * 1024 * 1024;
export const ALLOWED_PROFILER_EXTENSIONS = [".pdf", ".docx", ".txt", ".jpg", ".jpeg", ".png", ".webp"];

export interface ProfilerFileLike {
  name: string;
  size: number;
}

export interface ProfilerFileRejection {
  fileName: string;
  reason: string;
}

function extensionOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i >= 0 ? name.slice(i).toLowerCase() : "";
}

function mb(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

/**
 * Validates a batch of newly picked files against the upload limits. Each file gets
 * an accept-or-reject verdict with a human-readable reason so the UI never silently
 * drops a selection.
 */
export function validateProfilerFiles<T extends ProfilerFileLike>(
  incoming: T[],
  alreadyStaged: ProfilerFileLike[],
): { accepted: T[]; rejections: ProfilerFileRejection[] } {
  const accepted: T[] = [];
  const rejections: ProfilerFileRejection[] = [];
  let stagedCount = alreadyStaged.length;
  let stagedBytes = alreadyStaged.reduce((n, f) => n + (f.size || 0), 0);

  for (const file of incoming) {
    const name = file.name || "unnamed file";
    if (stagedCount >= MAX_PROFILER_FILES) {
      rejections.push({ fileName: name, reason: "not added — maximum 15 files per batch" });
      continue;
    }
    const ext = extensionOf(name);
    if (!ALLOWED_PROFILER_EXTENSIONS.includes(ext)) {
      rejections.push({
        fileName: name,
        reason: `is not supported — convert to ${ext === ".heic" ? "JPG/PNG or PDF" : "PDF, DOCX, TXT, JPG, PNG or WEBP"}`,
      });
      continue;
    }
    if (file.size > MAX_PROFILER_FILE_BYTES) {
      rejections.push({ fileName: name, reason: `exceeds 10 MB (${mb(file.size)} MB)` });
      continue;
    }
    if (stagedBytes + file.size > MAX_PROFILER_TOTAL_BYTES) {
      rejections.push({
        fileName: name,
        reason: `would push the batch over the 35 MB total limit (currently ${mb(stagedBytes)} MB)`,
      });
      continue;
    }
    accepted.push(file);
    stagedCount += 1;
    stagedBytes += file.size;
  }
  return { accepted, rejections };
}
