// ============================================================
// GET /api/profiler/universities/search?q= — combobox backend.
//   Layer 1: profiler_university_guidelines (MySQL cache; the 15
//            most-recent when q is empty so the dropdown opens full)
//   Layer 2: local ~10k university index
//   Layer 3: ROR v2 live fallback (only when Layers 1–2 yield < 5)
// Deduped by bare official_domain, capped at 15.
// ============================================================
import { NextRequest } from "next/server";
import { AuthError, authErrorResponse } from "@/lib/auth/consultant-session";
import { jsonNoStore, requireUser } from "@/lib/auth/rbac";
import {
  searchCachedGuidelines, searchLocalUniversities, searchRorApi,
  normalizeOfficialDomain, type DirectoryEntry,
} from "@/lib/profiler/university-guidelines";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CAP = 15;
const ROR_TRIGGER = 5;

export async function GET(request: NextRequest) {
  try {
    await requireUser(request);
    const q = (request.nextUrl.searchParams.get("q") ?? "").trim();

    interface Hit { canonicalName: string; country: string | null; officialDomain: string | null; cachedStatus?: string; }
    const out = new Map<string, Hit>();
    const push = (hit: Hit) => {
      const key = hit.officialDomain ?? `name:${hit.canonicalName.toLowerCase()}`;
      if (!out.has(key)) out.set(key, hit);
    };

    // Layer 1 — MySQL cache (populates the dropdown even with empty q)
    for (const r of await searchCachedGuidelines(q, CAP)) {
      push({
        canonicalName: r.canonicalName, country: r.country,
        officialDomain: r.officialDomain, cachedStatus: r.lookupStatus,
      });
    }

    // Layer 2 — local ~10k dataset
    for (const e of q ? searchLocalUniversities(q, CAP) : []) {
      push({ canonicalName: e.name, country: e.country, officialDomain: normalizeOfficialDomain(e.domain) });
    }

    // Layer 3 — ROR live fallback only when local coverage is thin
    if (q.length >= 2 && out.size < ROR_TRIGGER) {
      for (const e of await searchRorApi(q, CAP)) {
        push({ canonicalName: e.name, country: e.country, officialDomain: e.domain });
      }
    }

    return jsonNoStore({ universities: [...out.values()].slice(0, CAP) });
  } catch (error: any) {
    if (error instanceof AuthError) return authErrorResponse(error);
    console.error("university search error:", error);
    return jsonNoStore({ error: "University search failed.", code: "SEARCH_ERROR" }, { status: 500 });
  }
}
