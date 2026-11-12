import {
  BadGatewayException,
  BadRequestException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CrawlAiService } from "@/src/crawl/crawl.ai";
import { CrawlFetchError, safeFetch } from "@/src/crawl/crawl.safe-fetch";
import { IDatabaseService } from "@/src/database/database.service";

import { CompanyService } from "./company.service";

vi.mock("@/src/crawl/crawl.safe-fetch", () => ({
  safeFetch: vi.fn(),
  CrawlFetchError: class CrawlFetchError extends Error {},
}));

describe("CompanyService", () => {
  const mockDb = {
    create: vi.fn(),
    delete: vi.fn(),
    findAllByColumn: vi.fn(),
    findById: vi.fn(),
    search: vi.fn(),
    update: vi.fn(),
    withTransaction: vi.fn(),
  };
  const mockAi = { proposeMapping: vi.fn() };
  let service: CompanyService;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockDb.findAllByColumn.mockResolvedValue([]);
    mockDb.search.mockResolvedValue({ data: [], total: 0 });
    mockDb.findById.mockResolvedValue({ id: 1 });
    mockDb.update.mockResolvedValue([{ id: 1 }]);
    mockAi.proposeMapping.mockResolvedValue({ ok: false, retryable: false });

    const moduleRef = await Test.createTestingModule({
      providers: [
        CompanyService,
        { provide: IDatabaseService, useValue: mockDb },
        { provide: CrawlAiService, useValue: mockAi },
      ],
    }).compile();

    service = moduleRef.get(CompanyService);
  });

  it("filters to enabled companies when asked", async () => {
    await service.findAll(undefined, undefined, undefined, true);

    expect(mockDb.findAllByColumn).toHaveBeenCalledWith("companies", {
      filter: { enabled: true },
      pagination: undefined,
      sortBy: undefined,
    });
  });

  it("leaves the admin list unfiltered", async () => {
    await service.findAll();

    expect(mockDb.findAllByColumn).toHaveBeenCalledWith("companies", {
      pagination: undefined,
      sortBy: undefined,
    });
  });

  it("applies the enabled filter to name search too", async () => {
    await service.findAll("acme", undefined, undefined, true);

    expect(mockDb.search).toHaveBeenCalledWith("companies", ["name"], "acme", {
      filter: { enabled: true },
    });
  });

  it("resets pageKind when the career page changes", async () => {
    mockDb.findById.mockResolvedValue({
      id: 1,
      careerPageUrl: "https://old.test/jobs",
      pageKind: "spa",
    });
    mockDb.update.mockResolvedValue([{ id: 1 }]);

    await service.update(1, { careerPageUrl: "https://new.test/jobs" });

    expect(mockDb.findById).toHaveBeenCalledWith("companies", 1);
    expect(mockDb.update).toHaveBeenCalledWith(
      "companies",
      { careerPageUrl: "https://new.test/jobs", pageKind: null },
      { id: 1 },
    );
  });

  it("keeps pageKind when the career page is unchanged or absent", async () => {
    mockDb.findById.mockResolvedValue({
      id: 1,
      careerPageUrl: "https://old.test/jobs",
      pageKind: "spa",
    });
    mockDb.update.mockResolvedValue([{ id: 1 }]);

    await service.update(1, { careerPageUrl: "https://old.test/jobs" });
    expect(mockDb.update).toHaveBeenLastCalledWith(
      "companies",
      { careerPageUrl: "https://old.test/jobs" },
      { id: 1 },
    );

    await service.update(1, { name: "Acme" });
    expect(mockDb.update).toHaveBeenLastCalledWith(
      "companies",
      { name: "Acme" },
      { id: 1 },
    );
  });

  it("previews an API source with an explicit mapping without saving", async () => {
    vi.mocked(safeFetch).mockResolvedValue({
      text: JSON.stringify({
        jobs: [{ title: "Backend Engineer", url: "https://acme.test/jobs/1" }],
      }),
    } as never);

    const preview = await service.previewApiSource(1, {
      apiUrl: "https://acme.test/api/jobs",
      apiMapping: { listPath: "jobs", titleField: "title", urlField: "url" },
    });

    expect(preview.sampleJobs).toHaveLength(1);
    expect(preview.sampleJobs[0]?.title).toBe("Backend Engineer");
    expect(mockAi.proposeMapping).not.toHaveBeenCalled();
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it("asks the model for a mapping when none is given", async () => {
    vi.mocked(safeFetch).mockResolvedValue({
      text: JSON.stringify([
        { role: "Designer", link: "https://acme.test/jobs/2" },
      ]),
    } as never);
    mockAi.proposeMapping.mockResolvedValue({
      ok: true,
      value: { listPath: "", titleField: "role", urlField: "link" },
    });

    const preview = await service.previewApiSource(1, {
      apiUrl: "https://acme.test/api/jobs",
    });

    expect(mockAi.proposeMapping).toHaveBeenCalledOnce();
    expect(preview.mapping.titleField).toBe("role");
    expect(preview.sampleJobs[0]?.title).toBe("Designer");
  });

  it("reports an unavailable model so the admin can map by hand", async () => {
    vi.mocked(safeFetch).mockResolvedValue({ text: "[]" } as never);

    await expect(
      service.previewApiSource(1, { apiUrl: "https://acme.test/api/jobs" }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it("rejects a mapping that matches no jobs, with the problems", async () => {
    vi.mocked(safeFetch).mockResolvedValue({
      text: JSON.stringify({ jobs: [{ title: "No URL here" }] }),
    } as never);

    await expect(
      service.previewApiSource(1, {
        apiUrl: "https://acme.test/api/jobs",
        apiMapping: { listPath: "jobs", titleField: "title", urlField: "url" },
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("reports an unusable source as a client error, not a server error", async () => {
    vi.mocked(safeFetch).mockResolvedValue({ text: "<html>" } as never);

    await expect(
      service.previewApiSource(1, { apiUrl: "https://acme.test/api/jobs" }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("reports a failing source as a gateway error", async () => {
    const error = new CrawlFetchError("Fetch failed with status 500");
    Object.assign(error, { status: 500, retryable: true });
    vi.mocked(safeFetch).mockRejectedValue(error);

    await expect(
      service.previewApiSource(1, { apiUrl: "https://acme.test/api/jobs" }),
    ).rejects.toBeInstanceOf(BadGatewayException);
  });

  it("saves the API source and clears the old scrape verdict", async () => {
    await service.saveApiSource(1, {
      apiUrl: "https://acme.test/api/jobs",
      apiMapping: { listPath: "jobs", titleField: "title", urlField: "url" },
    });

    expect(mockDb.update).toHaveBeenCalledWith(
      "companies",
      {
        apiUrl: "https://acme.test/api/jobs",
        apiMapping: { listPath: "jobs", titleField: "title", urlField: "url" },
        provider: "json",
        pageKind: null,
        crawlError: null,
        failureKind: null,
        // A different source is due now, not on the old crawl's cadence.
        crawledAt: null,
      },
      { id: 1 },
    );
  });
});
