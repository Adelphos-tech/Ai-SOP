// ============================================================
// Display-label resolution for persisted `humanizer_runs.ryne_mode`
// values. Selectable modes get their label from the model registry
// (config or verified defaults); persisted-only modes (selective
// splices, detection-only runs) have fixed labels here. Unknown
// slugs resolve to null so callers omit the suffix instead of
// printing the raw slug or `undefined` — e.g. the context bar on a
// hydrated `?run=<id>` workspace, where no live humanize result
// exists to supply the mode.
// ============================================================

import type { RyneModelSpec } from "./ryne-models";

const RUN_MODE_LABELS: Record<string, string> = {
  balanced: "Balanced",
  titan: "Titan",
  apex: "Apex",
  selective: "Selective",
  detection_only: "Detection",
};

/** Label for a Ryne mode slug — model registry first (custom or
 *  auto-detected models keep their real label), then the persisted
 *  run-mode map, else null. */
export function ryneModeLabel(mode: string | null | undefined, models?: RyneModelSpec[]): string | null {
  if (!mode) return null;
  return models?.find(m => m.id === mode)?.label ?? RUN_MODE_LABELS[mode] ?? null;
}
