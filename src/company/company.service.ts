import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Injectable,
  ServiceUnavailableException,
} from "@nestjs/common";

import type { TSortEntry } from "@/src/config/guards/sort-by.decorator";
import { CrawlAiService } from "@/src/crawl/crawl.ai";
import { ATS_MAX_BODY_BYTES } from "@/src/crawl/crawl.constants";
import {
  API_PREVIEW_JOBS,
  applyMapping,
  parseJsonPayload,
  trimApiSample,
} from "@/src/crawl/crawl.json";
import type { IApiPreview } from "@/src/crawl/crawl.json";
import { CrawlFetchError, safeFetch } from "@/src/crawl/crawl.safe-fetch";
import { IDatabaseService } from "@/src/database/database.service";
import type {
  TCompany,
  TPagination,
  TSortBy,
} from "@/src/database/database.types";

import { ApiPreviewDto, ApiSourceDto } from "./dto/api-source.dto";
import { CreateCompanyDto, UpdateCompanyDto } from "./dto/company.dto";

@Injectable()
export class CompanyService {
  public constructor(
    private readonly db: IDatabaseService,
    private readonly ai: CrawlAiService,
  ) {}

  public async create(dto: CreateCompanyDto): Promise<TCompany> {
    return this.db.create("companies", dto);
  }

  public async findById(id: number): Promise<TCompany> {
    return this.db.findById("companies", id);
  }

  public async findAll(
    name?: string,
    pagination?: TPagination,
    sortBy?: TSortEntry[],
    enabled?: boolean,
  ): Promise<TCompany[]> {
    const filter = enabled === undefined ? undefined : { enabled };

    if (name) {
      const result = await this.db.search(
        "companies",
        ["name"],
        name,
        filter ? { filter } : undefined,
      );
      return result.data;
    }
    return this.db.findAllByColumn("companies", {
      ...(filter && { filter }),
      pagination,
      sortBy: sortBy as TSortBy<"companies">[],
    });
  }

  public async update(id: number, dto: UpdateCompanyDto): Promise<TCompany> {
    const current = await this.db.findById("companies", id);
    // A new career page can be a different page type; the old detection no
    // longer describes it.
    const patch =
      "careerPageUrl" in dto && dto.careerPageUrl !== current.careerPageUrl
        ? // eslint-disable-next-line @typescript-eslint/no-misused-spread
          { ...dto, pageKind: null }
        : dto;
    const [company] = await this.db.update("companies", patch, { id });
    return company;
  }

  /**
   * Fetches the API once, proposes a mapping when none is given, and returns
   * what that mapping yields. Saves nothing: the admin confirms first.
   */
  public async previewApiSource(
    id: number,
    dto: ApiPreviewDto,
  ): Promise<IApiPreview> {
    const company = await this.db.findById("companies", id);
    let payload: unknown;
    try {
      const { text } = await safeFetch(dto.apiUrl, {
        maxBytes: ATS_MAX_BODY_BYTES,
      });
      payload = parseJsonPayload(text);
    } catch (error) {
      if (!(error instanceof CrawlFetchError)) throw error;
      // A missing/invalid payload is the admin's URL; an upstream status or a
      // retryable network failure is the source's. Neither is a server error.
      throw error.status === undefined && !error.retryable
        ? new BadRequestException(error.message)
        : new BadGatewayException(error.message);
    }

    let mapping = dto.apiMapping;
    if (!mapping) {
      const proposed = await this.ai.proposeMapping(trimApiSample(payload));
      if (!proposed.ok) {
        throw new ServiceUnavailableException(
          "AI is unavailable; enter the API mapping by hand",
        );
      }
      mapping = proposed.value;
    }

    // A relative row URL resolves against the company's own site.
    const result = applyMapping(
      payload,
      mapping,
      company.careerPageUrl ?? dto.apiUrl,
    );
    if (result.items.length === 0) {
      throw new BadRequestException({
        message: "The mapping matched no jobs",
        problems: result.problems,
      });
    }

    return {
      mapping,
      sampleJobs: result.items.slice(0, API_PREVIEW_JOBS),
      problems: result.problems,
    };
  }

  public async saveApiSource(id: number, dto: ApiSourceDto): Promise<TCompany> {
    await this.db.findById("companies", id);
    const [company] = await this.db.update(
      "companies",
      {
        apiUrl: dto.apiUrl,
        apiMapping: dto.apiMapping,
        provider: "json",
        // The old scrape verdict and failure no longer describe this source.
        pageKind: null,
        crawlError: null,
        failureKind: null,
        // A different source is due now, not on the old crawl's cadence.
        crawledAt: null,
      },
      { id },
    );
    return company;
  }

  public async delete(id: number): Promise<void> {
    const systemJobs = await this.db.findAllByColumn("jobs", {
      filter: { companyId: id, userId: null },
    });
    const tracks = systemJobs.length
      ? await this.db.findAllByColumn("tracked_jobs", {
          filter: { jobId: systemJobs.map((job) => job.id) },
        })
      : [];

    if (tracks.length > 0) {
      throw new ConflictException({
        code: "COMPANY_HAS_TRACKED_JOBS",
        message: `This company has ${tracks.length} tracked jobs`,
        trackedJobCount: tracks.length,
        trackedUserCount: new Set(tracks.map((track) => track.userId)).size,
      });
    }

    await this.db.withTransaction(async (transaction) => {
      // Private jobs detach through the company FK's SET NULL.
      await this.db.delete(
        "jobs",
        { companyId: id, userId: null },
        true,
        transaction,
      );
      await this.db.delete("companies", { id }, false, transaction);
    });
  }
}
