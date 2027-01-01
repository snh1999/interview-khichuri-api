import { Injectable, Logger } from "@nestjs/common";
import { Interval } from "@nestjs/schedule";

import { isAppMode } from "@/src/common/app-mode";
import { IDatabaseService } from "@/src/database/database.service";
import type { TCompany, TInsert, TJob } from "@/src/database/database.types";
import { LookupsService } from "@/src/lookups/lookups.service";

import { CrawlAiService } from "./crawl.ai";
import type { TCrawlAiResult, TPageExtraction } from "./crawl.ai";
import {
  DRAIN_COMPANY_THROTTLE_MS,
  DRAIN_MAX_PAGES_PER_RUN,
  DRAIN_PAGE_SIZE,
  DRAIN_TICK_MS,
  MAX_CRAWL_ERROR_LENGTH,
  MAX_DESCRIPTION_LENGTH,
  MAX_DRAIN_ATTEMPTS_PER_JOB,
  MIN_PLAIN_DESCRIPTION,
  ROBOTS_CACHE_MS,
  cleanText,
} from "./crawl.constants";
import { CrawlHostPauseService } from "./crawl.host-pause";
import { CrawlRobotsService } from "./crawl.robots";
import { CrawlFetchError, safeFetch } from "./crawl.safe-fetch";
import type { TCrawlFailureKind, TFetchResult } from "./crawl.safe-fetch";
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
  /** Jobs held back by robots.txt, with their company, until the cache expires. */
  private readonly robotsUntil = new Map<
    string,
    { until: number; companyId: number | null }
  >();
  /** Last drain fetch per host with a nonzero robots `Crawl-delay`. */
  private readonly lastFetchAt = new Map<string, number>();
  private readonly robotsWarned = new Set<string>();
  /** Last drain reason written to each company, so only transitions write. */
  private readonly drainErrors = new Map<number, string>();
  /** Retryable failures per job: a page that always fails must not retry forever. */
  private readonly retries = new Map<string, number>();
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
    if (isAppMode()) return;
    if (this.draining) return;

    // A held job that closed or failed is never re-checked, so prune its hold
    // instead of keeping it for the process lifetime.
    const now = Date.now();
    for (const [jobId, hold] of this.robotsUntil) {
      if (hold.until <= now) this.robotsUntil.delete(jobId);
    }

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
    if (isAppMode()) return false;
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
      const page = await this._fetchDrainPage(job, job.url);
      if (!page) return;
      const pageDescription = this._descriptionOf(page.text);

      if (!this.ai.isAvailable()) {
        // AI only enriches a job. A real posting body is the job's own content,
        // so keep it and mark the job done instead of waiting on a key forever.
        // shortcut: a job finished during an AI pause is never re-enriched
        // (the drain reads `state: "none"` only); upgrade to an enrichment
        // pass over `ok` jobs with a null role if that matters.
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
        await this._handleExtractionFailure(job, extracted, pageDescription);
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
      this.retries.delete(job.id);
      await this._clearDrainError(job.companyId);
    } catch (error) {
      await this._handleDrainError(job, job.url, error);
    }
  }

  private async _fetchDrainPage(
    job: TJob,
    url: string,
  ): Promise<TFetchResult | null> {
    // robots.txt applies to the page being fetched, not to the provider that
    // listed it: a drain always fetches an HTML posting.
    if (!(await this.robots.isAllowed(url))) {
      await this._blockForRobots(job, url);
      return null;
    }

    // A `Crawl-delay` from the job's own host is a floor on how often this
    // drain may hit it, whatever provider listed the job. Leaving the job
    // `none` retries it on the next tick, once the delay has passed.
    if (!this._hostDelayElapsed(url)) return null;

    const page = await safeFetch(url, {
      // A redirect can land on a path robots.txt disallows.
      allowRedirect: (target) => this.robots.isAllowed(target),
    });
    const host = this._hostOf(url);
    if (host) this.hostPause.reset(host);
    return page;
  }

  private async _blockForRobots(job: TJob, url: string): Promise<void> {
    this._hold(job);
    this._warnRobots(url);
    await this._recordDrainError(
      job.companyId,
      this._robotsReason(url),
      "blocked",
    );
  }

  private async _handleExtractionFailure(
    job: TJob,
    extracted: Extract<TCrawlAiResult<TPageExtraction>, { ok: false }>,
    pageDescription: string | null,
  ): Promise<void> {
    // A 429 (or a key that vanished mid-call) leaves the job `none`.
    if (extracted.retryable) {
      // The fetch path's counter applies here too: a page the model can
      // never read must not hold this company's queue forever.
      if (!this._retriesExhausted(job.id)) {
        this.skipped.add(job.id);
        return;
      }
      if (pageDescription) {
        await this._storeAndSucceed(job, pageDescription);
        return;
      }
      await this._fail(job.id);
      return;
    }
    // The model's answer was unusable, but the page still describes the
    // job: an enrichment failure must not throw that away.
    if (pageDescription) {
      await this._storeAndSucceed(job, pageDescription);
      return;
    }
    await this._fail(job.id);
  }

  private async _handleDrainError(
    job: TJob,
    url: string,
    error: unknown,
  ): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof CrawlFetchError && error.retryable) {
      await this._handleRetryableDrainError(job, url, error, message);
      return;
    }

    // robots.txt disallows the page, possibly via a redirect: keep the job
    // `none` and hold it, as a failure would drop a job that still exists.
    if (error instanceof CrawlFetchError && error.kind === "blocked") {
      await this._blockForRobots(job, url);
      return;
    }

    // A DB blip, a lookup error or a key failure says nothing about the
    // posting: it must not fail the job for good.
    if (!(error instanceof CrawlFetchError)) {
      this.logger.warn("Unexpected drain error", { jobId: job.id, message });
      if (this._retriesExhausted(job.id)) await this._fail(job.id);
      return;
    }

    this.logger.warn("Could not drain job", {
      jobId: job.id,
      message,
    });
    // No company error here: an expired posting is a per-job outcome, and
    // stamping `crawl_error` for it would flag every company forever.
    await this._fail(job.id);
  }

  private async _handleRetryableDrainError(
    job: TJob,
    url: string,
    error: CrawlFetchError,
    message: string,
  ): Promise<void> {
    this.logger.warn("Retryable drain error, host paused", {
      jobId: job.id,
      status: error.status,
      message,
    });
    // A page that fails on every attempt would otherwise stay `none` and
    // keep the drain awake forever; after N tries it is a dead posting.
    if (this._retriesExhausted(job.id)) {
      await this._fail(job.id);
      return;
    }
    const host = this._hostOf(url);
    if (host) this.hostPause.pause(host, error.retryAfterMs);
    // `skipped` is only for jobs waiting on AI (`drainCompany` clears it);
    // the host pause is what holds this job back.
    await this._recordDrainError(
      job.companyId,
      message,
      error.kind ?? "fetch_failed",
    );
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

  /** Holds a job back until the robots rules that blocked it expire. */
  private _hold(job: TJob): void {
    this.robotsUntil.set(job.id, {
      until: Date.now() + this._robotsHoldMs(job.url),
      companyId: job.companyId,
    });
  }

  /**
   * Counts a retryable failure; true once the job has used its attempts.
   * The fetch and the AI path share the counter, so a page that always fails
   * cannot keep the queue awake forever.
   */
  private _retriesExhausted(jobId: string): boolean {
    const attempts = (this.retries.get(jobId) ?? 0) + 1;
    if (attempts >= MAX_DRAIN_ATTEMPTS_PER_JOB) return true;
    this.retries.set(jobId, attempts);
    return false;
  }

  /** True while the company still has a job held back by robots.txt. */
  private _companyHasHeldJobs(companyId: number | null): boolean {
    if (companyId === null) return false;
    const now = Date.now();
    for (const hold of this.robotsUntil.values()) {
      if (hold.companyId === companyId && hold.until > now) return true;
    }
    return false;
  }

  private _robotsBlocked(jobId: string): boolean {
    const hold = this.robotsUntil.get(jobId);
    if (!hold) return false;
    if (hold.until > Date.now()) return true;
    this.robotsUntil.delete(jobId);
    return false;
  }

  private _crawlDelayMs(company: TCompany): number {
    const host = this._hostOf(company.careerPageUrl);
    return host === null ? 0 : this.robots.cachedCrawlDelayMs(host);
  }

  /** True when this host's robots `Crawl-delay` has elapsed; records the fetch. */
  private _hostDelayElapsed(url: string): boolean {
    const host = this._hostOf(url);
    if (host === null) return true;
    const delay = this.robots.cachedCrawlDelayMs(host);
    if (delay === 0) return true;
    const last = this.lastFetchAt.get(host) ?? 0;
    // Same 1 s slack as the company throttle: a tick at the boundary must not
    // fail here and waste the whole minute.
    if (Date.now() - last < Math.max(delay - 1000, 0)) return false;
    this.lastFetchAt.set(host, Date.now());
    return true;
  }

  /** A held job must not outlive the robots entry that blocked it. */
  private _robotsHoldMs(url: string | null): number {
    const host = this._hostOf(url);
    return host === null ? ROBOTS_CACHE_MS : this.robots.cachedTtlMs(host);
  }

  /** The true cause when robots.txt blocks without a rule (a 401/403). */
  private _robotsReason(url: string | null): string {
    const host = this._hostOf(url);
    return (
      (host ? this.robots.blockReason(host) : undefined) ??
      "robots.txt disallows this job; held until the rules cache expires"
    );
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
    failureKind?: TCrawlFailureKind,
  ): Promise<void> {
    if (companyId === null) return;
    const text = message
      .replace(/[\u0000-\u001f]+/gu, " ")
      .trim()
      .slice(0, MAX_CRAWL_ERROR_LENGTH);
    // The kind is part of the key: the same text under a new kind is a change.
    const key = `${failureKind ?? ""}\u0000${text}`;
    if (!text || this.drainErrors.get(companyId) === key) return;

    // The crawl owns the admin-facing message: a close guard ("force a crawl
    // to confirm") or a fetch error must survive the minute tick. The drain
    // only ever replaces its own reason.
    if (!this.drainErrors.has(companyId)) {
      let current: TCompany | null = null;
      try {
        current = await this.db.findById("companies", companyId);
      } catch {
        // The company may be gone: the write below is what matters.
      }
      if (current?.crawlError) return;
    }

    await this.db.update(
      "companies",
      { crawlError: text, ...(failureKind ? { failureKind } : {}) },
      { id: companyId },
      undefined,
      true,
    );
    // Cache only after the write: a failed write must be retried next time.
    this.drainErrors.set(companyId, key);
  }

  /** The company's error was cleared elsewhere; drop the matching cache. */
  public clearError(companyId: number): void {
    this.drainErrors.delete(companyId);
  }

  /** The drain recovered, so the reason it wrote must not linger in the UI. */
  private async _clearDrainError(companyId: number | null): Promise<void> {
    if (companyId === null || !this.drainErrors.has(companyId)) return;
    // Another job of this company is still held: clearing now would drop the
    // reason while the hold is live, and the next tick would write it again.
    if (this._companyHasHeldJobs(companyId)) return;
    await this.db.update(
      "companies",
      { crawlError: null, failureKind: null },
      { id: companyId },
      undefined,
      true,
    );
    this.drainErrors.delete(companyId);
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
    this.retries.delete(job.id);
    await this._clearDrainError(job.companyId);
  }

  /**
   * One transaction: the row update fills only what the crawl left empty, so a
   * later crawl never overwrites feed or admin values.
   *
   * shortcut: "empty" is decided on the snapshot read before the AI call, so
   * an admin edit that lands during the call is overwritten; re-read the row
   * inside the transaction when that race matters.
   */
  private async _applyExtraction(
    job: TJob,
    description: string,
    extracted: TPageExtraction,
  ): Promise<void> {
    // shortcut: these lookups are created before the guarded update, so one
    // can be left unlinked when an admin finishes the job mid-drain. The rows
    // are shared and harmless; reorder the write if that ever matters.
    const roleId =
      job.roleId === null && extracted.roleName
        ? await this.lookups.resolveOrCreateName("roles", extracted.roleName)
        : null;
    // Saved topics (feed or admin) win: extraction only fills an empty set.
    const savedTopics = await this.db.findAllByColumn("job_topics", {
      filter: { jobId: job.id },
    });
    const topicIds =
      savedTopics.length === 0 && extracted.topicNames.length
        ? await this.lookups.resolveOrCreateNames(
            "topics",
            extracted.topicNames,
          )
        : [];

    const data: Partial<TInsert<"jobs">> = {
      description: cleanText(description),
      state: "ok",
      stateChangedAt: new Date(),
    };
    if (roleId !== null) data.roleId = roleId;
    this._fillExtractionFields(data, job, extracted);

    await this.db.withTransaction(async (transaction) => {
      const updated = await this.db.update(
        "jobs",
        data,
        { id: job.id, state: "none" },
        transaction,
        true,
      );
      // A row that no longer matches (an admin finished it mid-drain) must not
      // get this extraction's topics either.
      if (updated.length > 0 && topicIds.length > 0) {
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

  private _fillExtractionFields(
    data: Partial<TInsert<"jobs">>,
    job: TJob,
    extracted: TPageExtraction,
  ): void {
    if (job.workType === null && extracted.workType) {
      data.workType = extracted.workType;
    }
    if (job.salaryLower === null && extracted.salaryLower !== null) {
      data.salaryLower = extracted.salaryLower;
    }
    if (job.salaryUpper === null && extracted.salaryUpper !== null) {
      data.salaryUpper = extracted.salaryUpper;
    }
    if (job.currency === null && extracted.currency) {
      data.currency = extracted.currency;
    }
    if (
      job.experienceRequired === null &&
      extracted.experienceRequired !== null
    ) {
      data.experienceRequired = extracted.experienceRequired;
    }
    if (job.deadline === null && extracted.deadline) {
      data.deadline = extracted.deadline;
    }

    // The bounds are filled independently, but they are stored as one range:
    // an extracted bound must not cross the bound the job already has.
    const lower = data.salaryLower ?? job.salaryLower;
    const upper = data.salaryUpper ?? job.salaryUpper;
    if (
      typeof lower === "number" &&
      typeof upper === "number" &&
      upper < lower
    ) {
      delete data.salaryLower;
      delete data.salaryUpper;
    }
  }

  private async _fail(jobId: string): Promise<void> {
    this.retries.delete(jobId);
    await this.db.update(
      "jobs",
      { state: "failed", stateChangedAt: new Date() },
      { id: jobId, state: "none" },
      undefined,
      true,
    );
  }
}
