import { Injectable } from "@nestjs/common";

/** Consecutive failures on one host climb this ladder: 1h, 6h, 24h. */
const HOST_PAUSE_LADDER_MS = [60 * 60_000, 6 * 60 * 60_000, 24 * 60 * 60_000];
const MAX_PAUSE_MS = 24 * 60 * 60_000;

interface IHostPauseState {
  pausedUntil: number;
  step: number;
}

/**
 * In-memory per-host backoff. `Retry-After` wins when present (capped at 24h);
 * a restart only retries sooner, so the state is not persisted.
 */
@Injectable()
export class CrawlHostPauseService {
  private readonly hosts = new Map<string, IHostPauseState>();

  public isPaused(host: string, now: number = Date.now()): boolean {
    const state = this.hosts.get(host);
    return state !== undefined && state.pausedUntil > now;
  }

  public pause(
    host: string,
    retryAfterMs?: number,
    now: number = Date.now(),
  ): void {
    const state = this.hosts.get(host);
    // A failure during an active pause is the same incident: extend it, but do
    // not climb to the next rung (two overlapping errors must stay at 1h).
    const alreadyPaused = state !== undefined && state.pausedUntil > now;
    const step = state?.step ?? 0;
    const hinted =
      retryAfterMs !== undefined && retryAfterMs > 0
        ? Math.min(retryAfterMs, MAX_PAUSE_MS)
        : null;
    // An overlapping ladder failure does not push the window out either, or a
    // host failing every tick would never retry.
    const delay =
      hinted ??
      (alreadyPaused
        ? 0
        : HOST_PAUSE_LADDER_MS[
            Math.min(step, HOST_PAUSE_LADDER_MS.length - 1)
          ]);

    this.hosts.set(host, {
      pausedUntil: Math.max(state?.pausedUntil ?? 0, now + delay),
      step: alreadyPaused
        ? step
        : Math.min(step + 1, HOST_PAUSE_LADDER_MS.length - 1),
    });
  }

  public reset(host: string): void {
    this.hosts.delete(host);
  }
}
