import { describe, expect, it } from "vitest";

import { CrawlHostPauseService } from "../crawl.host-pause";

const HOUR = 60 * 60_000;

describe("CrawlHostPauseService", () => {
  it("pauses a host for an hour, then six, then a day", () => {
    const service = new CrawlHostPauseService();
    const start = 1_000_000;

    expect(service.isPaused("a.test", start)).toBe(false);

    service.pause("a.test", undefined, start);
    expect(service.isPaused("a.test", start + HOUR - 1)).toBe(true);
    expect(service.isPaused("a.test", start + HOUR)).toBe(false);

    service.pause("a.test", undefined, start + HOUR);
    expect(service.isPaused("a.test", start + 7 * HOUR - 1)).toBe(true);

    service.pause("a.test", undefined, start + 7 * HOUR);
    expect(service.isPaused("a.test", start + 31 * HOUR - 1)).toBe(true);
  });

  it("does not escalate while the host is still paused", () => {
    const service = new CrawlHostPauseService();

    service.pause("a.test", undefined, 0);
    service.pause("a.test", undefined, 30 * 60_000);

    // The second failure is the same incident: the pause stays one hour.
    expect(service.isPaused("a.test", HOUR - 1)).toBe(true);
    expect(service.isPaused("a.test", HOUR)).toBe(false);

    // The next incident after the pause expires still climbs to six hours.
    service.pause("a.test", undefined, HOUR);
    expect(service.isPaused("a.test", 7 * HOUR - 1)).toBe(true);
  });

  it("keeps the 24h step for later failures", () => {
    const service = new CrawlHostPauseService();

    for (const at of [0, HOUR, 7 * HOUR, 31 * HOUR]) {
      service.pause("a.test", undefined, at);
    }

    expect(service.isPaused("a.test", 31 * HOUR + 24 * HOUR - 1)).toBe(true);
  });

  it("prefers Retry-After and caps it at a day", () => {
    const service = new CrawlHostPauseService();

    service.pause("a.test", 30_000, 0);
    expect(service.isPaused("a.test", 29_999)).toBe(true);
    expect(service.isPaused("a.test", 30_000)).toBe(false);

    service.pause("b.test", 7 * 24 * HOUR, 0);
    expect(service.isPaused("b.test", 24 * HOUR - 1)).toBe(true);
    expect(service.isPaused("b.test", 24 * HOUR)).toBe(false);
  });

  it("ignores a non-positive Retry-After", () => {
    const service = new CrawlHostPauseService();

    service.pause("a.test", 0, 0);

    expect(service.isPaused("a.test", HOUR - 1)).toBe(true);
  });

  it("never shortens an active pause", () => {
    const service = new CrawlHostPauseService();

    service.pause("a.test", 2 * HOUR, 0);
    service.pause("a.test", 60_000, HOUR);

    expect(service.isPaused("a.test", 2 * HOUR - 1)).toBe(true);
    expect(service.isPaused("a.test", 2 * HOUR)).toBe(false);
  });

  it("resets the ladder for a host that recovers", () => {
    const service = new CrawlHostPauseService();

    service.pause("a.test", undefined, 0);
    service.pause("a.test", undefined, HOUR);
    expect(service.isPaused("a.test", 7 * HOUR - 1)).toBe(true);

    service.reset("a.test");
    expect(service.isPaused("a.test", 1)).toBe(false);

    service.pause("a.test", undefined, 0);
    expect(service.isPaused("a.test", HOUR - 1)).toBe(true);
    expect(service.isPaused("a.test", HOUR)).toBe(false);
  });

  it("tracks hosts independently", () => {
    const service = new CrawlHostPauseService();

    service.pause("a.test", undefined, 0);

    expect(service.isPaused("b.test", 0)).toBe(false);
  });
});
