// ============================================================
// useVisibilityPolling — silent background refresh that only runs
// while the tab is visible.
//   • setInterval fires onPoll only when document is visible
//   • coming back to visible / window focus triggers an immediate
//     poll (throttled to ≥5s so rapid tab-switching can't spam)
//   • every in-flight fetch is wrapped in an AbortController that
//     is cancelled on hide, unmount, or a newer poll — AbortError
//     is silently ignored
//   • SSR-safe: no-ops cleanly without document/window
//
// The scheduling core (createVisibilityPoller) is exported plain so
// unit tests can drive it with injected timers/visibility without
// a DOM or React renderer.
// ============================================================
import { useEffect, useRef } from "react";

export const POLL_INTERVAL_MS = 30_000;
export const FOCUS_THROTTLE_MS = 5_000;

export interface PollerEnv {
  /** Current visibility — return true to allow a tick. */
  isVisible: () => boolean;
  /** Called when visibility changes (e.g. visibilitychange/focus). */
  onWake: (handler: () => void) => () => void;
  /** Called when the tab hides (used to abort in-flight work). */
  onHide?: (handler: () => void) => () => void;
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
  now?: () => number;
}

export interface VisibilityPoller {
  /** Run one poll immediately (subject to the same in-flight guard). */
  tick: () => Promise<void>;
  stop: () => void;
  /** Whether an interval is currently scheduled. */
  readonly running: boolean;
  /** Whether a poll is currently in flight. */
  readonly inFlight: boolean;
}

export function createVisibilityPoller(
  onPoll: (signal: AbortSignal) => void | Promise<void>,
  opts: { intervalMs?: number; throttleMs?: number; env: PollerEnv },
): VisibilityPoller {
  const intervalMs = opts.intervalMs ?? POLL_INTERVAL_MS;
  const throttleMs = opts.throttleMs ?? FOCUS_THROTTLE_MS;
  const { env } = opts;
  const setIv = env.setIntervalFn ?? setInterval;
  const clearIv = env.clearIntervalFn ?? clearInterval;
  const now = env.now ?? Date.now;

  let timer: ReturnType<typeof setInterval> | null = null;
  let controller: AbortController | null = null;
  let lastWakeAt = 0;
  let stopped = false;
  let polling = false;

  const abortInFlight = () => {
    controller?.abort();
    controller = null;
  };

  const tick = async () => {
    if (stopped || polling || !env.isVisible()) return;
    polling = true;
    const ac = new AbortController();
    controller = ac;
    try {
      await onPoll(ac.signal);
    } catch (e: any) {
      if (e?.name !== "AbortError" && !ac.signal.aborted) throw e;
      // AbortError from a cancelled poll is expected — swallow it.
    } finally {
      polling = false;
      if (controller === ac) controller = null;
    }
  };

  const startTimer = () => {
    if (timer == null && !stopped) {
      timer = setIv(() => { void tick(); }, intervalMs);
    }
  };
  const stopTimer = () => {
    if (timer != null) { clearIv(timer); timer = null; }
  };

  // Throttled immediate refresh on wake/focus.
  const wake = () => {
    if (!env.isVisible()) return;
    startTimer();
    const t = now();
    if (t - lastWakeAt >= throttleMs) {
      lastWakeAt = t;
      void tick();
    }
  };
  const hide = () => { stopTimer(); abortInFlight(); };

  const offWake = env.onWake(wake);
  const offHide = env.onHide?.(hide);
  if (env.isVisible()) startTimer();

  return {
    tick,
    get running() { return timer != null; },
    get inFlight() { return polling; },
    stop() {
      stopped = true;
      stopTimer();
      abortInFlight();
      offWake();
      offHide?.();
    },
  };
}

/**
 * React hook: silent `onPoll` every `intervalMs` while the tab is
 * visible, an immediate throttled refresh on visibility/focus return,
 * and clean abort of any in-flight fetch. `enabled` lets the caller
 * pause polling (e.g. while an upload stream is running).
 */
export function useVisibilityPolling(
  onPoll: (signal: AbortSignal) => void | Promise<void>,
  opts: { intervalMs?: number; throttleMs?: number; enabled?: boolean } = {},
) {
  const { intervalMs = POLL_INTERVAL_MS, throttleMs = FOCUS_THROTTLE_MS, enabled = true } = opts;
  const pollRef = useRef(onPoll);
  pollRef.current = onPoll;

  useEffect(() => {
    if (!enabled || typeof document === "undefined" || typeof window === "undefined") return;
    const poller = createVisibilityPoller((signal) => pollRef.current(signal), {
      intervalMs,
      throttleMs,
      env: {
        isVisible: () => document.visibilityState === "visible",
        onWake: (h) => {
          const vis = () => { if (document.visibilityState === "visible") h(); };
          const focus = () => h();
          document.addEventListener("visibilitychange", vis);
          window.addEventListener("focus", focus);
          return () => {
            document.removeEventListener("visibilitychange", vis);
            window.removeEventListener("focus", focus);
          };
        },
        onHide: (h) => {
          const vis = () => { if (document.visibilityState !== "visible") h(); };
          document.addEventListener("visibilitychange", vis);
          return () => document.removeEventListener("visibilitychange", vis);
        },
      },
    });
    return () => poller.stop();
  }, [enabled, intervalMs, throttleMs]);
}
