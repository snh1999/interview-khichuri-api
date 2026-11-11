import { Injectable, Logger } from "@nestjs/common";
import { Interval } from "@nestjs/schedule";

import { IDatabaseService } from "@/src/database/database.service";
import type { TCompany, TInsert, TJob } from "@/src/database/database.types";
import { LookupsService } from "@/src/lookups/lookups.service";

import { CrawlAiService } from "./crawl.ai";
import type { TPageExtraction } from "./crawl.ai";
import {
  DRAIN_COMPANY_THROTTLE_MS,
  DRAIN_MAX_PAGES_PER_RUN,
  DRAIN_PAGE_SIZE,
  DRAIN_TICK_MS,
  MAX_CRAWL_ERROR_LENGTH,
  MAX_DESCRIPTION_LENGTH,
  MIN_PLAIN_DESCRIPTION,
  ROBOTS_CACHE_MS,
  cleanText,
} from "./crawl.constants";
import { CrawlHostPauseService } from "./crawl.host-pause";
import { CrawlRobotsService } from "./crawl.robots";
import { CrawlFetchError, safeFetch } from "./crawl.safe-fetch";
import {
  extractJobPostingDescription,
  extractMainText,
  htmlToText,
} from "./crawl.scrape";

/**
 * Fills `jobs.description` for crawled jobs, one job per company per minute.
 * Runs for paused (`enabled = false`) companies too: `enabled` only stops the
 * scheduled listing fetch, while a manual crawl can still have queued jobs.
 */
@Injectable()
export class CrawlDrainService {
  private readonly logger = new Logger(CrawlDrainService.name);

  private readonly cursors = new Map<number, number>();
  private readonly lastRun = new Map<number, number>();
  /** Jobs that need AI while it is paused/disabled; cleared when it is back. */
  private readonly skipped = new Set<string>();
  /** jobs held back by robots.txt until the rules cache expires */
  private readonly robotsUntil = new Map<string, number>();
  private readonly robotsWarned = new Set<string>();
  /** Last drain reason written to each company, so only transitions write. */
  private readonly drainErrors = new Map<number, string>();
  private draining = false;

  public constructor(
    private readonly db: IDatabaseService,
    private readonly ai: CrawlAiService,
    private readonly lookups: LookupsService,
    private readonly hostPause: CrawlHostPauseService,
    private readonly robots: CrawlRobotsService,
  ) {}

  @Interval(DRAIN_TICK_MS)
  public async runScheduledDrain(): Promise<void> {
    if (process.env.IS_APP_MODE) return;
    if (this.draining) return;

    this.draining = true;
    try {
      // One indexed count, so an enable/retry can never leave the drain idle
      // the way a cached "pending" flag did.
      const pending = await this.db.count("jobs", {
        userId: null,
        state: "none",
        closedAt: null,
      });
      if (pending === 0) return;

      await this.ai.refresh();

      const companies = await this.db.findAllByColumn("companies");
      for (const company of companies) {
        if (!company.provider) continue;
        // One broken company must not stall the others' backlog.
        try {
          await this.drainCompany(company);
        } catch (error) {
          this.logger.warn("Drain failed for a company", {
            companyId: company.id,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } finally {
      this.draining = false;
    }
  }

  /**
   * One job per company per minute. Returns whether the company may still have
   * `none` jobs, so the caller can keep the drain awake.
   */
  public async drainCompany(company: TCompany): Promise<boolean> {
    if (process.env.IS_APP_MODE) return false;
    // `enabled` only pauses scheduled listing fetches; a manual crawl still
    // inserts jobs, so their descriptions must be allowed to drain.
    if (!company.provider) return false;

    const companyId = company.id;
    const lastRun = this.lastRun.get(companyId) ?? 0;
    // A robots `Crawl-delay` is a floor on the throttle. Read it synchronously
    // from the cache: an await here would reopen the double-processing race the
    // `lastRun` claim exists to close.
    const crawlDelay =
      company.provider === "scrape" ? this._crawlDelayMs(company) : 0;
    // Throttled means unknown, not empty: assume work may remain.
    if (
      Date.now() - lastRun <
      Math.max(DRAIN_COMPANY_THROTTLE_MS, crawlDelay) - 1000
    ) {
      return true;
    }
    // Claim before the first await: the post-crawl call and the scheduled tick
    // can otherwise both pass the throttle and process the same job.
    this.lastRun.set(companyId, Date.now());

    if (this.ai.isAvailable()) {
      this.skipped.clear();
    }

    let offset = this.cursors.get(companyId) ?? 0;

    for (let pages = 0; pages < DRAIN_MAX_PAGES_PER_RUN; pages++) {
      const page = await this.db.findAllByColumn("jobs", {
        filter: { companyId, userId: null, state: "none", closedAt: null },
        // Postgres `now()` is the transaction start, so a crawl's inserts share
        // one `created_at`; `id` makes the OFFSET paging stable.
        sortBy: [
          { column: "createdAt", order: "asc" },
          { column: "id", order: "asc" },
        ],
        pagination: { limit: DRAIN_PAGE_SIZE, offset },
      });

      if (page.length === 0) {
        if (offset === 0) return false;
        offset = 0;
        this.cursors.set(companyId, 0);
        continue;
      }

      const job = page.find(
        (entry) =>
          !this.skipped.has(entry.id) &&
          !this._hostPaused(entry.url) &&
          !this._robotsBlocked(entry.id),
      );
      if (job) {
        // Processed jobs leave `none` and shift the page, so only the entries
        // before this one are known to be skipped.
        this.cursors.set(companyId, offset + page.indexOf(job));
        await this._drainJob(job);
        return true;
      }

      offset += page.length;
      this.cursors.set(companyId, offset);

      if (page.length < DRAIN_PAGE_SIZE) {
        this.cursors.set(companyId, 0);
        return true;
      }
    }

    return true;
  }

  private async _drainJob(job: TJob): Promise<void> {
    if (!job.url) {
      await this._fail(job.id);
      return;
    }

    try {
      // robots.txt applies to the page being fetched, not to the provider that
      // listed it: a drain always fetches an HTML posting.
      if (!(await this.robots.isAllowed(job.url))) {
        this.robotsUntil.set(job.id, Date.now() + ROBOTS_CACHE_MS);
        this._warnRobots(job.url);
        await this._recordDrainError(
          job.companyId,
          "robots.txt disallows this job; held until the rules cache expires",
        );
        return;
      }

      const page = await safeFetch(job.url);
      const host = this._hostOf(job.url);
      if (host) this.hostPause.reset(host);
      const pageDescription = this._descriptionOf(page.text);

      if (!this.ai.isAvailable()) {
        // AI only enriches a job. A real posting body is the job's own content,
        // so keep it and mark the job done instead of waiting on a key forever.
        if (pageDescription) {
          await this._storeAndSucceed(job, pageDescription);
          return;
        }
        this.skipped.add(job.id);
        return;
      }

      // AI gets text, never raw markup: the first 30k of an HTML page is
      // <head>, scripts and boilerplate, and the plan requires sanitized input.
      const extracted = await this.ai.extractPage(
        (extractMainText(page.text) ?? htmlToText(page.text)).trim(),
      );
      if (!extracted.ok) {
        // A 429 (or a key that vanished mid-call) leaves the job `none`.
        if (extracted.retryable) {
          this.skipped.add(job.id);
          return;
        }
        // The model's answer was unusable, but the page still describes the
        // job: an enrichment failure must not throw that away.
        if (pageDescription) {
          await this._storeAndSucceed(job, pageDescription);
          return;
        }
        await this._fail(job.id);
        return;
      }

      // The model's Markdown wins over the page text: the page text is flat
      // (every <li> is a bare line), and the app renders the description as
      // Markdown, so plain lines collapse into one run-on paragraph.
      const description =
        job.description ?? extracted.value.description ?? pageDescription;
      if (!description) {
        await this._fail(job.id);
        return;
      }

      await this._applyExtraction(job, description, extracted.value);
      if (job.companyId !== null) this.drainErrors.delete(job.companyId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof CrawlFetchError && error.retryable) {
        this.logger.warn("Retryable drain error, host paused", {
          jobId: job.id,
          status: error.status,
          message,
        });
        const host = this._hostOf(job.url);
        if (host) this.hostPause.pause(host, error.retryAfterMs);
        this.skipped.add(job.id);
        await this._recordDrainError(job.companyId, message);
        return;
      }

      this.logger.warn("Could not drain job", {
        jobId: job.id,
        message,
      });
      await this._recordDrainError(job.companyId, message);
      await this._fail(job.id);
    }
  }

  private _hostOf(url: string | null): string | null {
    if (!url) return null;
    try {
      return new URL(url).hostname;
    } catch {
      return null;
    }
  }

  private _hostPaused(url: string | null): boolean {
    const host = this._hostOf(url);
    return host !== null && this.hostPause.isPaused(host);
  }

  private _robotsBlocked(jobId: string): boolean {
    const until = this.robotsUntil.get(jobId);
    if (until === undefined) return false;
    if (until > Date.now()) return true;
    this.robotsUntil.delete(jobId);
    return false;
  }

  private _crawlDelayMs(company: TCompany): number {
    const host = this._hostOf(company.careerPageUrl);
    return host === null ? 0 : this.robots.cachedCrawlDelayMs(host);
  }

  private _warnRobots(url: string): void {
    const host = this._hostOf(url);
    if (host === null || this.robotsWarned.has(host)) return;
    this.robotsWarned.add(host);
    this.logger.warn("robots.txt disallows a job, holding it back", {
      host,
      jobUrl: url,
    });
  }

  /** Drain failures have no job column; they share `companies.crawl_error`. */
  private async _recordDrainError(
    companyId: number | null,
    message: string,
  ): Promise<void> {
    if (companyId === null) return;
    const text = message
      .replace(/[\u0000-\u001f]+/gu, " ")
      .trim()
      .slice(0, MAX_CRAWL_ERROR_LENGTH);
    if (!text || this.drainErrors.get(companyId) === text) return;

    this.drainErrors.set(companyId, text);
    await this.db.update(
      "companies",
      { crawlError: text },
      { id: companyId },
      undefined,
      true,
    );
  }

  private _descriptionOf(html: string): string | null {
    const posting = extractJobPostingDescription(html);
    if (posting) return posting.slice(0, MAX_DESCRIPTION_LENGTH);

    // Every page has nav and footers, so the whole-page fallback is not a
    // description: a JS shell would be stored as `ok` junk. Only a real
    // posting body counts; everything else goes to the AI (or stays `none`).
    const plain = extractMainText(html)?.trim() ?? "";
    return plain.length >= MIN_PLAIN_DESCRIPTION
      ? plain.slice(0, MAX_DESCRIPTION_LENGTH)
      : null;
  }

  private async _storeDescription(
    jobId: string,
    description: string,
    extra: Partial<TInsert<"jobs">> = {},
  ): Promise<void> {
    await this.db.update(
      "jobs",
      {
        description: cleanText(description),
        ...extra,
      },
      { id: jobId, state: "none" },
      undefined,
      true,
    );
  }

  /** A page description is enough on its own; AI is optional enrichment. */
  private async _storeAndSucceed(
    job: TJob,
    description: string,
  ): Promise<void> {
    await this._storeDescription(job.id, description, {
      state: "ok",
      stateChangedAt: new Date(),
    });
    if (job.companyId !== null) this.drainErrors.delete(job.companyId);
  }

  /**
   * One transaction: the row update fills only what the crawl left empty, so a
   * later crawl never overwrites feed or admin values.
   */
  private async _applyExtraction(
    job: TJob,
    description: string,
    extracted: TPageExtraction,
  ): Promise<void> {
    const roleId =
      (job.roleId ?? null) === null && extracted.roleName
        ? await this.lookups.resolveOrCreateName("roles", extracted.roleName)
        : null;
    const topicIds = extracted.topicNames.length
      ? await this.lookups.resolveOrCreateNames("topics", extracted.topicNames)
      : [];

    const data: Partial<TInsert<"jobs">> = {
      description: cleanText(description),
      state: "ok",
      stateChangedAt: new Date(),
    };
    if (roleId !== null) data.roleId = roleId;
    if ((job.workType ?? null) === null && extracted.workType) {
      data.workType = extracted.workType;
    }
    if ((job.salaryLower ?? null) === null && extracted.salaryLower !== null) {
      data.salaryLower = extracted.salaryLower;
    }
    if ((job.salaryUpper ?? null) === null && extracted.salaryUpper !== null) {
      data.salaryUpper = extracted.salaryUpper;
    }
    if ((job.currency ?? null) === null && extracted.currency) {
      data.currency = extracted.currency;
    }
    if (
      (job.experienceRequired ?? null) === null &&
      extracted.experienceRequired !== null
    ) {
      data.experienceRequired = extracted.experienceRequired;
    }
    if ((job.deadline ?? null) === null && extracted.deadline) {
      data.deadline = extracted.deadline;
    }

    await this.db.withTransaction(async (transaction) => {
      await this.db.update(
        "jobs",
        data,
        { id: job.id, state: "none" },
        transaction,
        true,
      );
      if (topicIds.length > 0) {
        await this.db.syncJunctionTable(
          "job_topics",
          { column: "jobId", value: job.id },
          "topicId",
          topicIds,
          transaction,
        );
      }
    });
  }

  private async _fail(jobId: string): Promise<void> {
    await this.db.update(
      "jobs",
      { state: "failed", stateChangedAt: new Date() },
      { id: jobId, state: "none" },
      undefined,
      true,
    );
  }
}
