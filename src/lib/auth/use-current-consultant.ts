"use client";

// ============================================================
// useCurrentConsultant — shared client-side fetch of /api/auth/me.
// ============================================================
// Module-level in-flight cache so the sidebar, top bar and pages do
// not each fire a duplicate request for the same session read.
// Role checks are display-only — every privileged action is still
// enforced server-side by requireAdmin().
// ============================================================

import { useEffect, useState } from "react";

export interface CurrentConsultant {
  id: string;
  email: string;
  name: string;
  role: string;
}

let inflight: Promise<CurrentConsultant | null> | null = null;

export function fetchCurrentConsultant(): Promise<CurrentConsultant | null> {
  if (!inflight) {
    inflight = fetch("/api/auth/me")
      .then(r => (r.ok ? r.json() : null))
      .then(data => (data?.consultant ?? null))
      .catch(() => null);
  }
  return inflight;
}

/** Bypasses the dedupe cache — for checks that must be fresh. */
export async function fetchCurrentConsultantFresh(): Promise<CurrentConsultant | null> {
  try {
    const res = await fetch("/api/auth/me");
    if (!res.ok) return null;
    const data = await res.json();
    return data?.consultant ?? null;
  } catch {
    return null;
  }
}

export function useCurrentConsultant(): CurrentConsultant | null {
  const [consultant, setConsultant] = useState<CurrentConsultant | null>(null);
  useEffect(() => {
    let live = true;
    fetchCurrentConsultant().then(c => {
      if (live) setConsultant(c);
    });
    return () => {
      live = false;
    };
  }, []);
  return consultant;
}
