import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class CrawlFetchError extends Error {
    public readonly status?: number;

    public constructor(message: string, extra: { status?: number } = {}) {
      super(message);
      this.name = "CrawlFetchError";
      this.status = extra.status;
    }
  }

  return { safeFetch: vi.fn(), CrawlFetchError };
});

vi.mock("../crawl.safe-fetch", () => ({
  safeFetch: mocks.safeFetch,
  CrawlFetchError: mocks.CrawlFetchError,
}));

import { ROBOTS_FALLBACK_TTL_MS } from "../crawl.constants";
import { CrawlRobotsService } from "../crawl.robots";

const robots = (text: string) => {
  mocks.safeFetch.mockResolvedValue({
    text,
    url: "",
    contentType: "text/plain",
  });
};

const rejection = (status: number) =>
  mocks.safeFetch.mockRejectedValue(
    new mocks.CrawlFetchError(`Fetch failed with status ${status}`, { status }),
  );

describe("CrawlRobotsService", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mocks.safeFetch.mockReset();
  });

  it("allows everything when robots.txt is missing", async () => {
    rejection(404);
    const service = new CrawlRobotsService();

    await expect(service.isAllowed("https://a.test/jobs/1")).resolves.toBe(
      true,
    );
  });

  it("allows everything when robots.txt is a 5xx", async () => {
    rejection(503);
    const service = new CrawlRobotsService();

    await expect(service.isAllowed("https://a.test/jobs/1")).resolves.toBe(
      true,
    );
  });

  it("allows everything when the fetch fails outright", async () => {
    mocks.safeFetch.mockRejectedValue(new Error("socket hang up"));
    const service = new CrawlRobotsService();

    await expect(service.isAllowed("https://a.test/jobs/1")).resolves.toBe(
      true,
    );
  });

  it("disallows everything on 401 and 403", async () => {
    rejection(403);
    const service = new CrawlRobotsService();

    await expect(service.isAllowed("https://a.test/jobs/1")).resolves.toBe(
      false,
    );
  });

  it("reports the remaining life of a held entry", async () => {
    rejection(403);
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    const service = new CrawlRobotsService();

    await service.isAllowed("https://a.test/jobs/1");
    // A bot block is not a 24 h rule, so a held job must not outlive it.
    expect(service.cachedTtlMs("a.test")).toBe(ROBOTS_FALLBACK_TTL_MS);

    now.mockReturnValue(ROBOTS_FALLBACK_TTL_MS - 60_000);
    expect(service.cachedTtlMs("a.test")).toBe(60_000);
  });

  it("names a bot block as the reason and retries it soon", async () => {
    rejection(403);
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    const service = new CrawlRobotsService();

    await service.isAllowed("https://a.test/jobs/1");
    expect(service.blockReason("a.test")).toBe(
      "robots.txt returned 403 (bot-blocked)",
    );

    // Not a rule, so it is not cached for the whole day.
    now.mockReturnValue(31 * 60_000);
    await service.isAllowed("https://a.test/jobs/1");
    expect(mocks.safeFetch).toHaveBeenCalledTimes(2);
  });

  it("rethrows a 429 so the host pause ladder runs", async () => {
    rejection(429);
    const service = new CrawlRobotsService();

    await expect(service.isAllowed("https://a.test/jobs/1")).rejects.toThrow(
      "status 429",
    );
  });

  it("honours Disallow and Allow rules", async () => {
    robots("User-agent: *\nDisallow: /private\n");
    const service = new CrawlRobotsService();

    await expect(service.isAllowed("https://a.test/private/x")).resolves.toBe(
      false,
    );
    await expect(service.isAllowed("https://a.test/jobs")).resolves.toBe(true);
  });

  it("lets the longest matching rule win", async () => {
    robots("User-agent: *\nDisallow: /jobs\nAllow: /jobs/public\n");
    const service = new CrawlRobotsService();

    await expect(
      service.isAllowed("https://a.test/jobs/public/1"),
    ).resolves.toBe(true);
    await expect(service.isAllowed("https://a.test/jobs/secret")).resolves.toBe(
      false,
    );
  });

  it("lets Allow win a tie", async () => {
    robots("User-agent: *\nDisallow: /jobs\nAllow: /jobs\n");
    const service = new CrawlRobotsService();

    await expect(service.isAllowed("https://a.test/jobs")).resolves.toBe(true);
  });

  it("supports wildcards and an end anchor", async () => {
    robots("User-agent: *\nDisallow: /*.pdf$\n");
    const service = new CrawlRobotsService();

    await expect(service.isAllowed("https://a.test/a/b.pdf")).resolves.toBe(
      false,
    );
    await expect(
      service.isAllowed("https://a.test/a/b.pdf?download=1"),
    ).resolves.toBe(true);
  });

  it("matches many wildcards without regex backtracking", async () => {
    robots("User-agent: *\nDisallow: /*a*a*a*a*a*b\n");
    const service = new CrawlRobotsService();
    const longPath = `/jobs/${"a".repeat(4000)}c`;

    await expect(service.isAllowed(`https://a.test${longPath}`)).resolves.toBe(
      true,
    );
    await expect(
      service.isAllowed(`https://a.test${longPath.slice(0, -1)}b`),
    ).resolves.toBe(false);
  });

  it("shares one robots.txt fetch between concurrent callers", async () => {
    let resolveFetch!: (value: {
      text: string;
      url: string;
      contentType: string;
    }) => void;
    mocks.safeFetch.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const service = new CrawlRobotsService();

    const first = service.isAllowed("https://a.test/jobs/1");
    const second = service.isAllowed("https://a.test/jobs/2");
    expect(mocks.safeFetch).toHaveBeenCalledTimes(1);

    resolveFetch({
      text: "User-agent: *\nDisallow: /private\n",
      url: "",
      contentType: "text/plain",
    });

    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(mocks.safeFetch).toHaveBeenCalledTimes(1);
  });

  it("prefers a group for its own product token over the wildcard", async () => {
    robots(
      "User-agent: *\nDisallow: /\n\nUser-agent: Interview-Khichuri-Crawler\nDisallow: /private\n",
    );
    const service = new CrawlRobotsService();

    await expect(service.isAllowed("https://a.test/jobs")).resolves.toBe(true);
    await expect(service.isAllowed("https://a.test/private")).resolves.toBe(
      false,
    );
  });

  it("merges every group that matches the product token", async () => {
    robots(
      "User-agent: Interview-Khichuri-Crawler\nDisallow: /a\n\nUser-agent: Interview-Khichuri-Crawler\nDisallow: /b\n",
    );
    const service = new CrawlRobotsService();

    await expect(service.isAllowed("https://a.test/a")).resolves.toBe(false);
    await expect(service.isAllowed("https://a.test/b")).resolves.toBe(false);
  });

  it("ignores comments and unknown directives", async () => {
    robots("# comment\nUser-agent: * # trailing\nSitemap: /s.xml\n");
    const service = new CrawlRobotsService();

    await expect(service.isAllowed("https://a.test/jobs")).resolves.toBe(true);
  });

  it("reads Crawl-delay into a synchronously available value", async () => {
    robots("User-agent: *\nCrawl-delay: 2.5\n");
    const service = new CrawlRobotsService();

    expect(service.cachedCrawlDelayMs("a.test")).toBe(0);
    await service.isAllowed("https://a.test/jobs");
    expect(service.cachedCrawlDelayMs("a.test")).toBe(2500);
  });

  it("keeps the slowest Crawl-delay across matching groups", async () => {
    robots(
      "User-agent: Interview-Khichuri-Crawler\nCrawl-delay: 1\n\nUser-agent: Interview-Khichuri-Crawler\nCrawl-delay: 3\n",
    );
    const service = new CrawlRobotsService();

    await service.isAllowed("https://a.test/jobs");

    expect(service.cachedCrawlDelayMs("a.test")).toBe(3000);
  });

  it("caps an absurd Crawl-delay at a day", async () => {
    robots("User-agent: *\nCrawl-delay: 999999\n");
    const service = new CrawlRobotsService();

    await service.isAllowed("https://a.test/jobs");

    expect(service.cachedCrawlDelayMs("a.test")).toBe(24 * 60 * 60_000);
  });

  it("does not match a group by a partial user agent", async () => {
    robots("User-agent: i\nDisallow: /private\n");
    const service = new CrawlRobotsService();

    await expect(service.isAllowed("https://a.test/private")).resolves.toBe(
      true,
    );
  });

  it("keeps a group together across a Sitemap line", async () => {
    robots(
      "User-agent: Interview-Khichuri-Crawler\nSitemap: /s.xml\nUser-agent: Other-Bot\nDisallow: /private\n",
    );
    const service = new CrawlRobotsService();

    await expect(service.isAllowed("https://a.test/private")).resolves.toBe(
      false,
    );
  });

  it("retries a failed robots.txt after the short fallback cache", async () => {
    rejection(503);
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    const service = new CrawlRobotsService();

    await service.isAllowed("https://a.test/jobs");
    expect(mocks.safeFetch).toHaveBeenCalledTimes(1);

    now.mockReturnValue(31 * 60_000);
    await service.isAllowed("https://a.test/jobs");
    expect(mocks.safeFetch).toHaveBeenCalledTimes(2);
  });

  it("caches robots.txt per host for a day", async () => {
    robots("User-agent: *\nDisallow: /private\n");
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    const service = new CrawlRobotsService();

    await service.isAllowed("https://a.test/jobs");
    await service.isAllowed("https://a.test/other");
    expect(mocks.safeFetch).toHaveBeenCalledTimes(1);

    now.mockReturnValue(24 * 60 * 60_000);
    await service.isAllowed("https://a.test/jobs");
    expect(mocks.safeFetch).toHaveBeenCalledTimes(2);
    expect(mocks.safeFetch).toHaveBeenLastCalledWith(
      "https://a.test/robots.txt",
      { maxRedirects: 5 },
    );
  });

  it("expires a cached Crawl-delay after a day", async () => {
    robots("User-agent: *\nCrawl-delay: 1\n");
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    const service = new CrawlRobotsService();

    await service.isAllowed("https://a.test/jobs");
    expect(service.cachedCrawlDelayMs("a.test")).toBe(1000);

    now.mockReturnValue(24 * 60 * 60_000);
    expect(service.cachedCrawlDelayMs("a.test")).toBe(0);
  });

  it("allows malformed URLs without a fetch", async () => {
    const service = new CrawlRobotsService();

    await expect(service.isAllowed("not a url")).resolves.toBe(true);
    expect(mocks.safeFetch).not.toHaveBeenCalled();
  });
});
