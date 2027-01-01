import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { IDatabaseService } from "@/src/database/database.service";
import type { TCompany, TJob } from "@/src/database/database.types";
import type { LookupsService } from "@/src/lookups/lookups.service";

const mocks = vi.hoisted(() => {
  class CrawlFetchError extends Error {
    public readonly status?: number;
    public readonly retryAfterMs?: number;
    public readonly retryable: boolean;
    public readonly kind?: string;

    public constructor(
      message: string,
      extra: {
        status?: number;
        retryAfterMs?: number;
        retryable?: boolean;
        kind?: string;
      } = {},
    ) {
      super(message);
      this.status = extra.status;
      this.retryAfterMs = extra.retryAfterMs;
      this.retryable = extra.retryable ?? false;
      this.kind = extra.kind;
    }
  }

  return { CrawlFetchError, safeFetch: vi.fn() };
});

vi.mock("../crawl.safe-fetch", () => ({
  safeFetch: mocks.safeFetch,
  CrawlFetchError: mocks.CrawlFetchError,
}));

import type { CrawlAiService } from "../crawl.ai";
import { MAX_DRAIN_ATTEMPTS_PER_JOB } from "../crawl.constants";
import { CrawlDrainService } from "../crawl.drain.service";

const companyOf = (overrides: Partial<TCompany> = {}): TCompany =>
  ({
    id: 1,
    name: "Acme",
    provider: "greenhouse",
    enabled: true,
    ...overrides,
  }) as TCompany;

const jobOf = (overrides: Partial<TJob> = {}): TJob =>
  ({
    id: "job-1",
    userId: null,
    companyId: 1,
    companyName: "Acme",
    provider: "greenhouse",
    externalId: "1",
    url: "https://careers.example.com/jobs/1",
    title: "Engineer",
    description: null,
    roleId: null,
    workType: null,
    salaryLower: null,
    salaryUpper: null,
    currency: null,
    experienceRequired: null,
    deadline: null,
    state: "none",
    stateChangedAt: new Date("2026-01-01"),
    missedCrawls: 0,
    closedAt: null,
    ...overrides,
  }) as TJob;

const ldPage = (description: string) =>
  `<html><script type="application/ld+json">${JSON.stringify({
    "@type": "JobPosting",
    description,
  })}</script></html>`;

/** Long enough to clear MIN_PLAIN_DESCRIPTION. */
const longText = "Backend role. ".repeat(30).trim();

const db = {
  count: vi.fn(),
  findAllByColumn: vi.fn(),
  findById: vi.fn(),
  syncJunctionTable: vi.fn(),
  update: vi.fn(),
  withTransaction: vi.fn((fn: (transaction: undefined) => Promise<void>) =>
    fn(undefined),
  ),
};

const lookups = {
  resolveOrCreateName: vi.fn(),
  resolveOrCreateNames: vi.fn(),
};

const hostPause = {
  isPaused: vi.fn((_host: string) => false),
  pause: vi.fn(),
  reset: vi.fn(),
};

const robots = {
  isAllowed: vi.fn(() => Promise.resolve(true)),
  cachedCrawlDelayMs: vi.fn(() => 0),
  cachedTtlMs: vi.fn(() => 24 * 60 * 60_000),
  blockReason: vi.fn(),
};

const extraction = (overrides: Record<string, unknown> = {}) => ({
  description: null,
  roleName: null,
  topicNames: [],
  workType: null,
  salaryLower: null,
  salaryUpper: null,
  currency: null,
  experienceRequired: null,
  deadline: null,
  ...overrides,
});

const ai = {
  refresh: vi.fn(),
  isAvailable: vi.fn(() => false),
  isPaused: vi.fn(() => false),
  extractPage: vi.fn(),
};

let service: CrawlDrainService;
let company: TCompany;
let jobs: TJob[] = [];

const useJobs = (
  overrides: Partial<TCompany> = {},
  initial: TJob[] = [],
  topics: { jobId: string; topicId: number }[] = [],
) => {
  company = companyOf(overrides);
  jobs = initial;
  db.update.mockImplementation(
    (
      table: string,
      data: Record<string, unknown>,
      filter: { id?: string; state?: string },
    ) => {
      if (table === "jobs") {
        const matched = jobs.filter(
          (job) =>
            job.id === filter.id &&
            (filter.state === undefined || job.state === filter.state),
        );
        jobs = jobs.map((job) =>
          job.id === filter.id ? { ...job, ...data } : job,
        );
        return Promise.resolve(matched);
      }
      return Promise.resolve([]);
    },
  );
  db.findAllByColumn.mockImplementation(
    (
      table: string,
      options?: { pagination?: { offset?: number; limit?: number } },
    ) => {
      if (table === "companies") return Promise.resolve([company]);
      if (table === "job_topics") return Promise.resolve(topics);
      if (table !== "jobs") return Promise.resolve([]);
      const offset = options?.pagination?.offset ?? 0;
      const limit = options?.pagination?.limit ?? 25;
      return Promise.resolve(
        jobs
          .filter((job) => job.state === "none")
          .slice(offset, offset + limit),
      );
    },
  );
  db.count.mockResolvedValue(
    initial.filter((job) => job.state === "none").length,
  );
};

const jobUpdates = () =>
  db.update.mock.calls.filter(([table]) => table === "jobs");

const jobQueryOffsets = (): number[] =>
  (
    db.findAllByColumn.mock.calls as [
      string,
      { pagination?: { offset?: number } }?,
    ][]
  )
    .filter(([table]) => table === "jobs")
    .map(([, options]) => options?.pagination?.offset ?? 0);

describe("CrawlDrainService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-27T10:00:00.000Z"));
    ai.isAvailable.mockReturnValue(false);
    ai.isPaused.mockReturnValue(false);
    hostPause.isPaused.mockImplementation(() => false);
    robots.isAllowed.mockResolvedValue(true);
    robots.cachedCrawlDelayMs.mockReturnValue(0);
    robots.cachedTtlMs.mockReturnValue(24 * 60 * 60_000);
    robots.blockReason.mockReturnValue(undefined);
    lookups.resolveOrCreateName.mockResolvedValue(null);
    lookups.resolveOrCreateNames.mockResolvedValue([]);
    db.findById.mockImplementation(() => Promise.resolve(company));
    service = new CrawlDrainService(
      db as unknown as IDatabaseService,
      ai as unknown as CrawlAiService,
      lookups as unknown as LookupsService,
      hostPause as never,
      robots as never,
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("succeeds on the page description while AI is unavailable", async () => {
    useJobs({}, [jobOf()]);
    mocks.safeFetch.mockResolvedValue({
      text: ldPage("<p>Real description</p>"),
    });

    await service.drainCompany(company);

    expect(jobUpdates()).toEqual([
      [
        "jobs",
        {
          description: "Real description",
          state: "ok",
          stateChangedAt: new Date("2026-10-27T10:00:00.000Z"),
        },
        { id: "job-1", state: "none" },
        undefined,
        true,
      ],
    ]);
    expect(lookups.resolveOrCreateNames).not.toHaveBeenCalled();
  });

  it("keeps the page description when the model's answer is unusable", async () => {
    useJobs({}, [jobOf()]);
    ai.isAvailable.mockReturnValue(true);
    ai.extractPage.mockResolvedValue({ ok: false, retryable: false });
    mocks.safeFetch.mockResolvedValue({
      text: ldPage("<p>Real description</p>"),
    });

    await service.drainCompany(company);

    expect(jobUpdates()[0][1]).toMatchObject({
      description: "Real description",
      state: "ok",
    });
  });

  it("prefers the main element over the whole page", async () => {
    useJobs({}, [jobOf()]);
    mocks.safeFetch.mockResolvedValue({
      text: `<html><body><nav>Menu</nav><main><p>${longText}</p></main><footer>Foot</footer></body></html>`,
    });

    await service.drainCompany(company);

    expect(jobUpdates()[0][1]).toMatchObject({ description: longText });
    expect(jobs[0].state).toBe("ok");
  });

  it("ignores a short plain-text fallback", async () => {
    useJobs({}, [jobOf()]);
    mocks.safeFetch.mockResolvedValue({
      text: "<html><body><nav>Menu</nav><p>Enable JavaScript</p></body></html>",
    });

    await service.drainCompany(company);

    expect(jobUpdates()).toHaveLength(0);
    expect(jobs[0].state).toBe("none");
  });

  it("ignores whole-page text without a main or article element", async () => {
    useJobs({}, [jobOf()]);
    mocks.safeFetch.mockResolvedValue({
      text: `<html><body><p>${longText}</p></body></html>`,
    });

    await service.drainCompany(company);

    expect(jobUpdates()).toHaveLength(0);
    expect(jobs[0].state).toBe("none");
  });

  it("uses an article body when there is no main element", async () => {
    useJobs({}, [jobOf()]);
    mocks.safeFetch.mockResolvedValue({
      text: `<html><body><article><p>${longText}</p></article></body></html>`,
    });

    await service.drainCompany(company);

    expect(jobUpdates()[0][1]).toMatchObject({ description: longText });
  });

  it("leaves the job none and skips it while AI is disabled", async () => {
    useJobs({}, [jobOf()]);
    mocks.safeFetch.mockResolvedValue({ text: "<html></html>" });

    await service.drainCompany(company);
    vi.setSystemTime(new Date("2026-10-27T10:01:01.000Z"));
    await service.drainCompany(company);

    expect(jobUpdates()).toHaveLength(0);
    expect(mocks.safeFetch).toHaveBeenCalledTimes(1);
  });

  it("uses the AI description when the page has none", async () => {
    useJobs({}, [jobOf()]);
    ai.isAvailable.mockReturnValue(true);
    ai.extractPage.mockResolvedValue({
      ok: true,
      value: extraction({ description: "AI description" }),
    });
    mocks.safeFetch.mockResolvedValue({ text: "<html></html>" });

    await service.drainCompany(company);

    expect(jobUpdates()[0][1]).toMatchObject({
      description: "AI description",
      state: "ok",
    });
  });

  it("prefers the AI description over the flat page text", async () => {
    useJobs({}, [jobOf()]);
    ai.isAvailable.mockReturnValue(true);
    ai.extractPage.mockResolvedValue({
      ok: true,
      value: extraction({ description: "## Requirements\n\n- Node" }),
    });
    mocks.safeFetch.mockResolvedValue({
      text: ldPage("<ul><li>Node</li><li>Postgres</li></ul>"),
    });

    await service.drainCompany(company);

    expect(jobUpdates()[0][1]).toMatchObject({
      description: "## Requirements\n\n- Node",
      state: "ok",
    });
  });

  it("keeps the page text when the model returns no description", async () => {
    useJobs({}, [jobOf()]);
    ai.isAvailable.mockReturnValue(true);
    ai.extractPage.mockResolvedValue({
      ok: true,
      value: extraction({ description: null }),
    });
    mocks.safeFetch.mockResolvedValue({
      text: ldPage("<p>Real description</p>"),
    });

    await service.drainCompany(company);

    expect(jobUpdates()[0][1]).toMatchObject({
      description: "Real description",
      state: "ok",
    });
  });

  it("writes role, topics and optional fields in one transaction", async () => {
    useJobs({}, [jobOf()]);
    ai.isAvailable.mockReturnValue(true);
    ai.extractPage.mockResolvedValue({
      ok: true,
      value: extraction({
        currency: "USD",
        deadline: new Date("2026-12-01T00:00:00.000Z"),
        description: "AI description",
        experienceRequired: 4,
        roleName: "Engineer",
        salaryLower: 100000,
        salaryUpper: 150000,
        topicNames: ["React", "Node"],
        workType: "remote",
      }),
    });
    lookups.resolveOrCreateName.mockResolvedValue(12);
    lookups.resolveOrCreateNames.mockResolvedValue([3, 4]);
    mocks.safeFetch.mockResolvedValue({ text: "<html></html>" });

    await service.drainCompany(company);

    expect(lookups.resolveOrCreateName).toHaveBeenCalledWith(
      "roles",
      "Engineer",
    );
    expect(lookups.resolveOrCreateNames).toHaveBeenCalledWith("topics", [
      "React",
      "Node",
    ]);
    expect(jobUpdates()[0][1]).toMatchObject({
      currency: "USD",
      deadline: new Date("2026-12-01T00:00:00.000Z"),
      description: "AI description",
      experienceRequired: 4,
      roleId: 12,
      salaryLower: 100000,
      salaryUpper: 150000,
      state: "ok",
      workType: "remote",
    });
    expect(db.syncJunctionTable).toHaveBeenCalledWith(
      "job_topics",
      { column: "jobId", value: "job-1" },
      "topicId",
      [3, 4],
      undefined,
    );
  });

  it("keeps saved topics when extraction also returns topics", async () => {
    useJobs({}, [jobOf()], [{ jobId: "job-1", topicId: 9 }]);
    ai.isAvailable.mockReturnValue(true);
    ai.extractPage.mockResolvedValue({
      ok: true,
      value: extraction({
        description: "AI description",
        topicNames: ["React"],
      }),
    });
    mocks.safeFetch.mockResolvedValue({ text: "<html></html>" });

    await service.drainCompany(company);

    expect(lookups.resolveOrCreateNames).not.toHaveBeenCalled();
    expect(db.syncJunctionTable).not.toHaveBeenCalled();
  });

  it("never writes a salary range that crosses the stored bound", async () => {
    useJobs({}, [jobOf({ salaryLower: 300 })]);
    ai.isAvailable.mockReturnValue(true);
    ai.extractPage.mockResolvedValue({
      ok: true,
      value: extraction({ description: "AI description", salaryUpper: 200 }),
    });
    mocks.safeFetch.mockResolvedValue({ text: "<html></html>" });

    await service.drainCompany(company);

    expect(jobUpdates()[0][1]).not.toHaveProperty("salaryUpper");
  });

  it("never overwrites fields the job already has", async () => {
    useJobs({}, [
      jobOf({
        currency: "EUR",
        description: "Existing",
        experienceRequired: 2,
        roleId: 7,
        salaryLower: 90000,
        workType: "hybrid",
      }),
    ]);
    ai.isAvailable.mockReturnValue(true);
    ai.extractPage.mockResolvedValue({
      ok: true,
      value: extraction({
        currency: "USD",
        description: "AI description",
        experienceRequired: 5,
        roleName: "Other role",
        salaryLower: 120000,
        workType: "onsite",
      }),
    });
    lookups.resolveOrCreateName.mockResolvedValue(99);
    mocks.safeFetch.mockResolvedValue({ text: "<html></html>" });

    await service.drainCompany(company);

    expect(lookups.resolveOrCreateName).not.toHaveBeenCalled();
    expect(jobUpdates()[0][1]).toEqual({
      description: "Existing",
      state: "ok",
      stateChangedAt: expect.any(Date),
    });
  });

  it("marks the job failed when AI returns nothing", async () => {
    useJobs({}, [jobOf()]);
    ai.isAvailable.mockReturnValue(true);
    ai.extractPage.mockResolvedValue({
      ok: false,
      retryable: false,
    });
    mocks.safeFetch.mockResolvedValue({ text: "<html></html>" });

    await service.drainCompany(company);

    expect(jobUpdates()[0][1]).toMatchObject({ state: "failed" });
  });

  it("leaves the job none when the AI call paused on a 429", async () => {
    useJobs({}, [jobOf()]);
    ai.isAvailable.mockReturnValue(true);
    ai.extractPage.mockResolvedValue({
      ok: false,
      retryable: true,
    });
    mocks.safeFetch.mockResolvedValue({ text: "<html></html>" });

    await service.drainCompany(company);

    expect(jobUpdates()).toHaveLength(0);
    expect(jobs[0].state).toBe("none");
  });

  it("leaves the job none when the drain hits an unexpected error", async () => {
    useJobs({}, [jobOf()]);
    mocks.safeFetch.mockRejectedValue(new Error("boom"));

    await service.drainCompany(company);

    // A DB blip or a bug says nothing about the posting: it is retried.
    expect(jobUpdates()).toHaveLength(0);
    expect(jobs[0].state).toBe("none");
  });

  it("fails a job after repeated unexpected errors", async () => {
    useJobs({}, [jobOf()]);
    mocks.safeFetch.mockRejectedValue(new Error("boom"));

    for (let attempt = 0; attempt < MAX_DRAIN_ATTEMPTS_PER_JOB - 1; attempt++) {
      await service.drainCompany(company);
      vi.advanceTimersByTime(61_000);
    }
    expect(jobs[0].state).toBe("none");

    await service.drainCompany(company);

    expect(jobs[0].state).toBe("failed");
  });

  it("fails a job after repeated AI failures instead of retrying forever", async () => {
    useJobs({}, [jobOf()]);
    ai.isAvailable.mockReturnValue(true);
    ai.extractPage.mockResolvedValue({ ok: false, retryable: true });
    mocks.safeFetch.mockResolvedValue({ text: "<html></html>" });

    for (let attempt = 0; attempt < MAX_DRAIN_ATTEMPTS_PER_JOB - 1; attempt++) {
      await service.drainCompany(company);
      vi.advanceTimersByTime(61_000);
    }
    expect(jobs[0].state).toBe("none");

    await service.drainCompany(company);

    expect(jobs[0].state).toBe("failed");
  });

  it("orders pending jobs by created_at then id and skips closed rows", async () => {
    useJobs({}, [jobOf()]);
    mocks.safeFetch.mockResolvedValue({ text: ldPage("First") });

    await service.drainCompany(company);

    const call = db.findAllByColumn.mock.calls.find(
      ([table]) => table === "jobs",
    );
    expect(call?.[1]).toMatchObject({
      filter: { companyId: 1, userId: null, state: "none", closedAt: null },
      sortBy: [
        { column: "createdAt", order: "asc" },
        { column: "id", order: "asc" },
      ],
    });
  });

  it("hands the AI page text instead of raw markup", async () => {
    useJobs({}, [jobOf()]);
    ai.isAvailable.mockReturnValue(true);
    ai.extractPage.mockResolvedValue({
      ok: true,
      value: extraction({ description: "AI description" }),
    });
    mocks.safeFetch.mockResolvedValue({
      text: `<html><head><script>var x = 1</script></head><body><p>Apply now</p></body></html>`,
    });

    await service.drainCompany(company);

    expect(ai.extractPage).toHaveBeenCalledWith("Apply now");
  });

  it("strips NUL bytes from an AI description", async () => {
    useJobs({}, [jobOf()]);
    ai.isAvailable.mockReturnValue(true);
    ai.extractPage.mockResolvedValue({
      ok: true,
      value: extraction({ description: "AI\u0000 text" }),
    });
    mocks.safeFetch.mockResolvedValue({ text: "<html></html>" });

    await service.drainCompany(company);

    expect(jobUpdates()[0][1]).toMatchObject({ description: "AI text" });
  });

  it("keeps draining other companies when one throws", async () => {
    useJobs();
    db.count.mockResolvedValue(1);
    const second = companyOf({ id: 2, atsBoardId: "other" });
    db.findAllByColumn.mockResolvedValue([company, second]);
    const spy = vi
      .spyOn(service, "drainCompany")
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(false);

    await service.runScheduledDrain();

    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenLastCalledWith(second);
  });

  it("drains jobs of a disabled company", async () => {
    useJobs({ enabled: false }, [jobOf()]);
    mocks.safeFetch.mockResolvedValue({ text: ldPage("Paused but queued") });

    await expect(service.drainCompany(company)).resolves.toBe(true);

    expect(jobUpdates()[0][1]).toMatchObject({
      description: "Paused but queued",
    });
    expect(jobs[0].state).toBe("ok");
  });

  it("drains at most one job per company per minute", async () => {
    useJobs({}, [
      jobOf(),
      jobOf({
        id: "job-2",
        externalId: "2",
        url: "https://careers.example.com/jobs/2",
      }),
    ]);
    mocks.safeFetch.mockResolvedValue({ text: ldPage("First") });

    await service.drainCompany(company);
    await service.drainCompany(company);

    expect(jobUpdates()).toHaveLength(1);

    vi.setSystemTime(new Date("2026-10-27T10:01:01.000Z"));
    await service.drainCompany(company);

    expect(jobUpdates()).toHaveLength(2);
    expect(jobUpdates()[1][2]).toEqual({ id: "job-2", state: "none" });
  });

  it("claims the throttle before awaiting so concurrent callers cannot double-pick", async () => {
    useJobs({}, [
      jobOf(),
      jobOf({
        id: "job-2",
        externalId: "2",
        url: "https://careers.example.com/jobs/2",
      }),
    ]);
    mocks.safeFetch.mockResolvedValue({ text: ldPage("First") });

    await Promise.all([
      service.drainCompany(company),
      service.drainCompany(company),
    ]);

    expect(jobUpdates()).toHaveLength(1);
  });

  it("advances the cursor only past the jobs it skipped", async () => {
    useJobs({}, [
      jobOf(),
      jobOf({
        id: "job-2",
        externalId: "2",
        url: "https://careers.example.com/jobs/2",
      }),
      jobOf({
        id: "job-3",
        externalId: "3",
        url: "https://careers.example.com/jobs/3",
      }),
    ]);
    ai.isAvailable.mockReturnValue(false);
    mocks.safeFetch.mockResolvedValue({ text: "<html></html>" });

    await service.drainCompany(company);
    vi.setSystemTime(new Date("2026-10-27T10:01:01.000Z"));
    await service.drainCompany(company);
    vi.setSystemTime(new Date("2026-10-27T10:02:02.000Z"));
    await service.drainCompany(company);

    // job-1 stays `none` and skipped, so the second drain starts at 0 and the
    // third at 1; the page length would have moved it to 3 and wrapped.
    expect(jobQueryOffsets()).toEqual([0, 0, 1]);
  });

  it("is a no-op in app mode", async () => {
    useJobs();
    process.env.IS_APP_MODE = "true";
    try {
      await service.drainCompany(company);
      await service.runScheduledDrain();
      expect(db.findAllByColumn).not.toHaveBeenCalled();
    } finally {
      delete process.env.IS_APP_MODE;
    }
  });

  it("idles the scheduled tick when no system job is pending", async () => {
    useJobs();
    db.count.mockResolvedValue(0);

    await service.runScheduledDrain();
    expect(db.findAllByColumn).not.toHaveBeenCalled();

    db.count.mockResolvedValue(1);
    await service.runScheduledDrain();
    expect(db.findAllByColumn).toHaveBeenCalled();
  });

  it("does not overlap scheduled drains", async () => {
    useJobs({}, [jobOf()]);
    db.count.mockResolvedValue(1);
    mocks.safeFetch.mockResolvedValue({ text: ldPage("First") });

    let release!: (rows: TCompany[]) => void;
    db.findAllByColumn.mockImplementationOnce(
      () => new Promise<TCompany[]>((resolve) => (release = resolve)),
    );

    const first = service.runScheduledDrain();
    await service.runScheduledDrain();
    await Promise.resolve();
    await Promise.resolve();
    expect(db.findAllByColumn).toHaveBeenCalledTimes(1);

    release([company]);
    await first;
  });

  it("pauses the host and keeps the job pending on a retryable status", async () => {
    useJobs({}, [jobOf()]);
    mocks.safeFetch.mockRejectedValue(
      new mocks.CrawlFetchError("Fetch failed with status 429", {
        status: 429,
        retryAfterMs: 5_000,
        retryable: true,
      }),
    );

    await service.drainCompany(company);

    expect(hostPause.pause).toHaveBeenCalledWith("careers.example.com", 5_000);
    expect(jobUpdates()).toHaveLength(0);
    expect(jobs[0].state).toBe("none");
    expect(db.update).toHaveBeenCalledWith(
      "companies",
      {
        crawlError: "Fetch failed with status 429",
        failureKind: "fetch_failed",
      },
      { id: 1 },
      undefined,
      true,
    );
  });

  it("fails a job after repeated retryable failures instead of retrying forever", async () => {
    useJobs({}, [jobOf()]);
    mocks.safeFetch.mockRejectedValue(
      new mocks.CrawlFetchError("Fetch failed with status 503", {
        status: 503,
        retryable: true,
      }),
    );

    for (let attempt = 0; attempt < MAX_DRAIN_ATTEMPTS_PER_JOB - 1; attempt++) {
      await service.drainCompany(company);
      vi.advanceTimersByTime(61_000);
    }
    expect(jobs[0].state).toBe("none");

    await service.drainCompany(company);

    expect(jobs[0].state).toBe("failed");
  });

  it("fails a job on a terminal status and leaves the host unpaused", async () => {
    useJobs({}, [jobOf()]);
    mocks.safeFetch.mockRejectedValue(
      new mocks.CrawlFetchError("Fetch failed with status 404", {
        status: 404,
        retryable: false,
      }),
    );

    await service.drainCompany(company);

    expect(hostPause.pause).not.toHaveBeenCalled();
    expect(jobUpdates()[0][1]).toMatchObject({ state: "failed" });
    // An expired posting is a per-job outcome, not a company crawl error.
    expect(
      db.update.mock.calls.filter(([table]) => table === "companies"),
    ).toHaveLength(0);
  });

  it("writes a drain reason only when it changes", async () => {
    useJobs({}, [
      jobOf(),
      jobOf({
        id: "job-2",
        externalId: "2",
        url: "https://careers.example.com/jobs/2",
      }),
    ]);
    mocks.safeFetch.mockRejectedValue(
      new mocks.CrawlFetchError("Fetch failed with status 429", {
        status: 429,
        retryable: true,
      }),
    );

    await service.drainCompany(company);
    vi.setSystemTime(new Date("2026-10-27T10:01:01.000Z"));
    await service.drainCompany(company);

    expect(
      db.update.mock.calls.filter(([table]) => table === "companies"),
    ).toHaveLength(1);
    expect(db.update).toHaveBeenCalledWith(
      "companies",
      {
        crawlError: "Fetch failed with status 429",
        failureKind: "fetch_failed",
      },
      { id: 1 },
      undefined,
      true,
    );
  });

  it("clears the company error once the drain recovers", async () => {
    useJobs({}, [jobOf()]);
    mocks.safeFetch.mockRejectedValueOnce(
      new mocks.CrawlFetchError("Fetch failed with status 503", {
        status: 503,
        retryable: true,
      }),
    );

    await service.drainCompany(company);
    vi.setSystemTime(new Date("2026-10-27T10:01:01.000Z"));
    mocks.safeFetch.mockResolvedValueOnce({ text: ldPage("Fine") });
    await service.drainCompany(company);

    // The admin must not keep reading a failure the drain already recovered from.
    expect(db.update).toHaveBeenCalledWith(
      "companies",
      { crawlError: null, failureKind: null },
      { id: 1 },
      undefined,
      true,
    );
  });

  it("leaves a crawl-owned error alone", async () => {
    useJobs({}, [jobOf()]);
    db.findById.mockImplementation(() =>
      Promise.resolve({
        ...company,
        crawlError: "Close guard tripped: force a crawl to confirm.",
        failureKind: "close_guard",
      }),
    );
    mocks.safeFetch.mockRejectedValue(
      new mocks.CrawlFetchError("Fetch failed with status 429", {
        status: 429,
        retryable: true,
      }),
    );

    await service.drainCompany(company);

    // The crawl's message is the actionable one: the drain must not replace it.
    expect(
      db.update.mock.calls.filter(([table]) => table === "companies"),
    ).toHaveLength(0);
  });

  it("keeps the drain reason while another job of the company is held", async () => {
    useJobs({}, [
      jobOf(),
      jobOf({
        id: "job-2",
        externalId: "2",
        url: "https://careers.example.com/jobs/2",
      }),
    ]);
    robots.isAllowed.mockResolvedValue(false);
    robots.blockReason.mockReturnValue("robots.txt returned 403 (bot-blocked)");

    // The first job is held back by robots.txt.
    await service.drainCompany(company);

    vi.setSystemTime(new Date("2026-10-27T10:01:01.000Z"));
    robots.isAllowed.mockResolvedValue(true);
    mocks.safeFetch.mockResolvedValue({ text: ldPage("Fine") });
    await service.drainCompany(company);

    // The second job succeeded, but the first one is still held: clearing the
    // reason now would drop it while it is still true.
    expect(
      db.update.mock.calls.filter(
        ([table, data]) =>
          table === "companies" &&
          (data as { crawlError?: string | null }).crawlError === null,
      ),
    ).toHaveLength(0);
  });

  it("resets the host pause after a successful fetch", async () => {
    useJobs({}, [jobOf()]);
    mocks.safeFetch.mockResolvedValue({ text: ldPage("Fine") });

    await service.drainCompany(company);

    expect(hostPause.reset).toHaveBeenCalledWith("careers.example.com");
  });

  it("skips jobs on a paused host instead of stalling the queue", async () => {
    useJobs({}, [
      jobOf({ url: "https://paused.test/jobs/1" }),
      jobOf({
        id: "job-2",
        externalId: "2",
        url: "https://healthy.test/jobs/2",
      }),
    ]);
    hostPause.isPaused.mockImplementation(
      (host: string) => host === "paused.test",
    );
    mocks.safeFetch.mockResolvedValue({ text: ldPage("Second") });

    await service.drainCompany(company);

    expect(mocks.safeFetch).toHaveBeenCalledWith(
      "https://healthy.test/jobs/2",
      {
        allowRedirect: expect.any(Function),
      },
    );
    expect(jobs[0].state).toBe("none");
  });

  it("holds a scrape job when robots.txt disallows it", async () => {
    useJobs({ provider: "scrape" }, [jobOf({ provider: "scrape" })]);
    robots.isAllowed.mockResolvedValue(false);

    await service.drainCompany(company);
    vi.setSystemTime(new Date("2026-10-27T10:01:01.000Z"));
    await service.drainCompany(company);

    expect(mocks.safeFetch).not.toHaveBeenCalled();
    expect(robots.isAllowed).toHaveBeenCalledTimes(1);
    expect(jobs[0].state).toBe("none");
    expect(db.update).toHaveBeenCalledWith(
      "companies",
      {
        crawlError:
          "robots.txt disallows this job; held until the rules cache expires",
        failureKind: "blocked",
      },
      { id: 1 },
      undefined,
      true,
    );
  });

  it("asks robots.txt before fetching an ATS posting page", async () => {
    useJobs({}, [jobOf()]);
    robots.isAllowed.mockResolvedValue(false);

    await service.drainCompany(company);

    expect(robots.isAllowed).toHaveBeenCalledWith(
      "https://careers.example.com/jobs/1",
    );
    expect(mocks.safeFetch).not.toHaveBeenCalled();
    expect(jobs[0].state).toBe("none");
  });

  it("reports a bot-blocked robots.txt instead of a rule", async () => {
    useJobs({ provider: "scrape" }, [jobOf({ provider: "scrape" })]);
    robots.isAllowed.mockResolvedValue(false);
    robots.blockReason.mockReturnValue("robots.txt returned 403 (bot-blocked)");

    await service.drainCompany(company);

    expect(db.update).toHaveBeenCalledWith(
      "companies",
      {
        crawlError: "robots.txt returned 403 (bot-blocked)",
        failureKind: "blocked",
      },
      { id: 1 },
      undefined,
      true,
    );
  });

  it("releases a bot-blocked job when the robots entry expires", async () => {
    useJobs({ provider: "scrape" }, [jobOf({ provider: "scrape" })]);
    robots.isAllowed.mockResolvedValue(false);
    robots.blockReason.mockReturnValue("robots.txt returned 403 (bot-blocked)");
    robots.cachedTtlMs.mockReturnValue(30 * 60_000);

    await service.drainCompany(company);
    expect(mocks.safeFetch).not.toHaveBeenCalled();

    // The hold must end with the entry, not outlive it for a day.
    vi.setSystemTime(new Date("2026-10-27T10:31:00.000Z"));
    robots.isAllowed.mockResolvedValue(true);
    mocks.safeFetch.mockResolvedValue({ text: ldPage("Fine") });
    await service.drainCompany(company);

    expect(mocks.safeFetch).toHaveBeenCalledTimes(1);
  });

  it("throttles a job host's Crawl-delay for any provider", async () => {
    useJobs({ provider: "json", careerPageUrl: null }, [
      jobOf({ provider: "json" }),
      jobOf({
        id: "job-2",
        externalId: "2",
        provider: "json",
        url: "https://careers.example.com/jobs/2",
      }),
    ]);
    robots.cachedCrawlDelayMs.mockReturnValue(10 * 60_000);
    mocks.safeFetch.mockResolvedValue({ text: ldPage("Fine") });

    await service.drainCompany(company);
    vi.setSystemTime(new Date("2026-10-27T10:01:01.000Z"));
    await service.drainCompany(company);

    // The host delay holds the second job; the 1 min company throttle alone
    // would have fetched it.
    expect(mocks.safeFetch).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date("2026-10-27T10:10:00.000Z"));
    await service.drainCompany(company);
    expect(mocks.safeFetch).toHaveBeenCalledTimes(2);
  });

  it("does not burn a tick when a Crawl-delay just clears the throttle", async () => {
    useJobs(
      { provider: "scrape", careerPageUrl: "https://careers.example.com/jobs" },
      [jobOf({ provider: "scrape" })],
    );
    robots.cachedCrawlDelayMs.mockReturnValue(61_000);
    ai.isAvailable.mockReturnValue(true);
    ai.extractPage.mockResolvedValue({ ok: false, retryable: true });
    mocks.safeFetch.mockResolvedValue({ text: ldPage("Fine") });

    await service.drainCompany(company);
    vi.setSystemTime(new Date("2026-10-27T10:01:00.000Z"));
    await service.drainCompany(company);

    // The company throttle passes 1 s early, so the host check must agree.
    expect(mocks.safeFetch).toHaveBeenCalledTimes(2);
  });

  it("waits out a robots Crawl-delay before draining the next job", async () => {
    useJobs(
      {
        provider: "scrape",
        careerPageUrl: "https://careers.example.com/jobs",
      },
      [
        jobOf({ provider: "scrape" }),
        jobOf({
          id: "job-2",
          externalId: "2",
          provider: "scrape",
          url: "https://careers.example.com/jobs/2",
        }),
      ],
    );
    robots.cachedCrawlDelayMs.mockReturnValue(10 * 60_000);
    mocks.safeFetch.mockResolvedValue({ text: ldPage("Fine") });

    await service.drainCompany(company);
    vi.setSystemTime(new Date("2026-10-27T10:01:01.000Z"));
    await service.drainCompany(company);

    expect(mocks.safeFetch).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date("2026-10-27T10:10:00.000Z"));
    await service.drainCompany(company);

    expect(mocks.safeFetch).toHaveBeenCalledTimes(2);
    expect(mocks.safeFetch).toHaveBeenLastCalledWith(
      "https://careers.example.com/jobs/2",
      { allowRedirect: expect.any(Function) },
    );
  });
});
