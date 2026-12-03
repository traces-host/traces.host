/**
 * Per-service alert limits. Every new fingerprint is an issue and an alert, and anyone can send
 * distinct messages through `POST /api/errors/client` (service `web-client`): enough of them and
 * the webhook rate-limits the tracker, so real alerts are lost. Two owner settings guard it:
 *
 * - `ERRORS_ALERT_MUTED_SERVICES`: services that never alert (their issues still open).
 * - `ERRORS_ALERT_MAX_PER_SERVICE_PER_HOUR`: at most this many alerts per service per window.
 *   A window opens with a service's first alert and lasts an hour; alerts past the cap are
 *   skipped and counted, and once the window is over one summary says how many were.
 *
 * Both unset: every alert goes out (the behaviour before these settings). State is in memory,
 * so a restart opens fresh windows; the tracker runs as one instance.
 */

export const ALERT_WINDOW_MS = 60 * 60_000;

export interface AlertLimitConfig {
  /** Null → no cap. */
  maxPerServicePerHour: number | null;
  mutedServices: readonly string[];
}

export type AlertDecision =
  | { send: true }
  | { send: false; reason: "muted" }
  /** `firstInWindow`: the first alert this window skipped (worth a warning). */
  | { send: false; reason: "capped"; firstInWindow: boolean };

/** A closed window that skipped alerts, for its summary. */
export interface SuppressedWindow {
  service: string;
  suppressed: number;
  cap: number;
  from: Date;
  to: Date;
}

interface Window {
  start: number;
  sent: number;
  suppressed: number;
}

export class AlertLimiter {
  private readonly windows = new Map<string, Window>();
  private readonly closed: SuppressedWindow[] = [];
  private readonly muted: ReadonlySet<string>;
  private readonly cap: number | null;

  constructor(config: AlertLimitConfig) {
    this.muted = new Set(config.mutedServices);
    this.cap = config.maxPerServicePerHour;
  }

  /** Whether an alert for `service` goes out now; counts it either way. */
  decide(service: string, nowMs: number): AlertDecision {
    if (this.muted.has(service)) return { send: false, reason: "muted" };
    const cap = this.cap;
    if (cap === null) return { send: true };
    this.close(service, nowMs);
    let w = this.windows.get(service);
    if (!w) {
      w = { start: nowMs, sent: 0, suppressed: 0 };
      this.windows.set(service, w);
    }
    if (w.sent < cap) {
      w.sent++;
      return { send: true };
    }
    w.suppressed++;
    return { send: false, reason: "capped", firstInWindow: w.suppressed === 1 };
  }

  /** Closes every window that is over and returns those that skipped alerts (once each). */
  takeSummaries(nowMs: number): SuppressedWindow[] {
    for (const service of [...this.windows.keys()]) this.close(service, nowMs);
    return this.closed.splice(0);
  }

  private close(service: string, nowMs: number): void {
    const w = this.windows.get(service);
    if (!w || nowMs - w.start < ALERT_WINDOW_MS) return;
    this.windows.delete(service);
    if (w.suppressed > 0) {
      this.closed.push({
        service,
        suppressed: w.suppressed,
        cap: this.cap ?? 0,
        from: new Date(w.start),
        to: new Date(w.start + ALERT_WINDOW_MS),
      });
    }
  }
}
