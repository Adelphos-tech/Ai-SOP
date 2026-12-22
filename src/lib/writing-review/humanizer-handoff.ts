// ============================================================
// Cross-tab → /humanizer handoff.
//
// "Send to Humanizer" opens /humanizer in a NEW tab — the SOP text
// rides along in a single-use localStorage slot keyed by a random
// token (never in the URL). Stale slots older than TTL are pruned on
// every write/read. No DB rows are created by the handoff itself —
// a humanizer_runs version appears only when Ryne finishes a pass.
// ============================================================

export interface HumanizerHandoff {
  text: string;
  studentId?: string;
  profilerProfileId?: string;
  applicationId?: string;
  applicantName?: string;
  targetUniversity?: string;
  program?: string;
  country?: string;
  createdAt: number;
}

export const HANDOFF_PREFIX = "sop-humanizer-handoff:";
export const HANDOFF_TTL_MS = 10 * 60_000; // 10 minutes

/** Minimal Storage surface so the helper is testable without a DOM. */
interface StorageLike {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
  key(i: number): string | null;
  readonly length: number;
}

function defaultStorage(): StorageLike | null {
  try {
    const s = (globalThis as any).localStorage;
    return s && typeof s.getItem === "function" ? (s as StorageLike) : null;
  } catch {
    return null; // storage blocked (private mode etc.)
  }
}

/** Drops expired/undecodable handoff slots. Call on every read/write. */
export function pruneHandoffs(st: StorageLike | null = defaultStorage(), now = Date.now()): void {
  if (!st) return;
  const dead: string[] = [];
  for (let i = 0; i < st.length; i++) {
    const k = st.key(i);
    if (!k?.startsWith(HANDOFF_PREFIX)) continue;
    try {
      const p = JSON.parse(st.getItem(k) ?? "");
      if (!p || typeof p.createdAt !== "number" || now - p.createdAt > HANDOFF_TTL_MS) dead.push(k);
    } catch {
      dead.push(k);
    }
  }
  for (const k of dead) {
    try { st.removeItem(k); } catch { /* best-effort */ }
  }
}

/** Stores the payload under a fresh token and returns the /humanizer
 *  URL — the URL carries only the token + short entity ids, never
 *  document text. Returns null if storage is unavailable. */
export function createHandoffUrl(
  payload: Omit<HumanizerHandoff, "createdAt">,
  st: StorageLike | null = defaultStorage(),
): { token: string; url: string } | null {
  if (!st) return null;
  pruneHandoffs(st);
  const token = crypto.randomUUID();
  try {
    st.setItem(HANDOFF_PREFIX + token, JSON.stringify({ ...payload, createdAt: Date.now() }));
  } catch {
    return null; // quota exceeded
  }
  const qs = new URLSearchParams({ handoff: token });
  if (payload.studentId) qs.set("studentId", payload.studentId);
  if (payload.profilerProfileId) qs.set("profilerProfileId", payload.profilerProfileId);
  if (payload.applicationId) qs.set("applicationId", payload.applicationId);
  return { token, url: `/humanizer?${qs.toString()}` };
}

/** Reads + deletes the handoff slot. Single-use: a second read of the
 *  same token returns null; expired slots return null. */
export function consumeHandoff(
  token: string,
  st: StorageLike | null = defaultStorage(),
): Omit<HumanizerHandoff, "createdAt"> | null {
  if (!st || !token) return null;
  const key = HANDOFF_PREFIX + token;
  let payload: HumanizerHandoff | null = null;
  try {
    const raw = st.getItem(key);
    if (raw) {
      const p = JSON.parse(raw);
      if (p && typeof p.createdAt === "number" && Date.now() - p.createdAt <= HANDOFF_TTL_MS) payload = p;
    }
  } catch {
    payload = null;
  }
  try { st.removeItem(key); } catch { /* best-effort */ }
  pruneHandoffs(st);
  if (!payload) return null;
  const { createdAt: _createdAt, ...rest } = payload;
  return rest;
}

/** Browser entry point for "Send to Humanizer" buttons — stores the
 *  payload and opens /humanizer in a new tab. Falls back to the
 *  id-params-only URL when storage is unavailable (text won't carry). */
export function openHumanizerInNewTab(payload: Omit<HumanizerHandoff, "createdAt">): string {
  const made = createHandoffUrl(payload);
  const qs = new URLSearchParams();
  if (payload.studentId) qs.set("studentId", payload.studentId);
  if (payload.profilerProfileId) qs.set("profilerProfileId", payload.profilerProfileId);
  if (payload.applicationId) qs.set("applicationId", payload.applicationId);
  const url = made?.url ?? `/humanizer${qs.size ? `?${qs.toString()}` : ""}`;
  if (typeof window !== "undefined") window.open(url, "_blank", "noopener,noreferrer");
  return url;
}
