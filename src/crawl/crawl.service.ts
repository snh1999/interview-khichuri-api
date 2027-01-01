import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { Cron, Interval } from "@nestjs/schedule";

import { isAppMode } from "@/src/common/app-mode";
import { normalizeJobUrl } from "@/src/common/url";
import { IDatabaseService } from "@/src/database/database.service";
import type { TCompany, TJob, TJobInsert } from "@/src/database/database.types";

import { CrawlAiService } from "./crawl.ai";
import { ATS_BOARD_ID_REGEX, atsHost, fetchAtsListing } from "./crawl.ats";
import {
  CLOSE_GUARD_MIN_OPEN,
  CLOSE_GUARD_RATIO,
  CRAWL_CADENCE_MS,
  CRAWL_FAILURE_BACKOFF_MS,
  CRAWL_TICK_MS,
  MAX_AI_ANCHORS,
  MAX_AI_INPUT_LENGTH,
  MAX_CRAWL_ERROR_LENGTH,
  MAX_EXTERNAL_ID_LENGTH,
  MAX_LINKS,
  MAX_URL_LENGTH,
  MAX_NEW_JOBS_PER_CRAWL,
  MISSED_CRAWLS_BEFORE_CLOSE,
  RETENTION_MS,
  cleanText,
  hashListing,
  toFeed,
} from "./crawl.constants";
import type { TListingItem } from "./crawl.constants";
import { CrawlDrainService } from "./crawl.drain.service";
import { CrawlHostPauseService } from "./crawl.host-pause";
import { fetchJsonListing } from "./crawl.json";
import { CrawlRobotsService } from "./crawl.robots";
import { CrawlFetchError, safeFetch } from "./crawl.safe-fetch";
import type { TFetchResult } from "./crawl.safe-fetch";
import {
  extractAnchors,
  hostMatches,
  htmlToText,
  looksLikeSpaShell,
  scrapeListing,
  siteHost,
} from "./crawl.scrape";

interface ILoadedListing {
  items: TListingItem[];
  hash: string;
  complete: boolean;
}

interface IUpsertPlan {
  updates: { id: string; data: Partial<TJobInsert> }[];
  inserts: TJobInsert[];
  matchedIds: Set<string>;
}

@Injectable()
export class CrawlService {
  private readonly logger = new Logger(CrawlService.name);

  /** Companies with a crawl in flight; a manual crawl can overlap the tick. */
  private readonly running = new Set<number>();
  /** Last attempt per company, for the failure backoff (never persisted). */
  private readonly lastAttempt = new Map<number, number>();
  private crawling = false;

  public constructor(
    private readonly db: IDatabaseService,
    private readonly ai: CrawlAiService,
    private readonly drain: CrawlDrainService,
    private readonly hostPause: CrawlHostPauseService,
    private readonly robots: CrawlRobotsService,
  ) {}

  @Interval(CRAWL_TICK_MS)
  public async runScheduledCrawl(): Promise<void> {
    // A tick can outlive the interval; overlapping ticks would re-run the due
    // scan and the AI refresh for no gain.
    if (isAppMode() || this.crawling) return;

    this.crawling = true;
    try {
      // The owner and its keys are resolved once per tick, not once per
      // company: a manual crawl before the first tick still resolves them.
      await this.ai.refresh();

      for (const company of await this._dueCompanies()) {
        // A company crawled earlier in this run may have paused its host. The
        // pause exists to stop hammering a rate-limited host, so the rest of
        // the run must respect it too.
        const host = this._sourceHost(company);
        if (host && this.hostPause.isPaused(host)) {
          this.logger.warn("Crawl skipped: the source host is paused", {
            companyId: company.id,
            host,
          });
          continue;
        }
        try {
          await this.crawlCompany(company.id);
        } catch (error) {
          // One company's failure must not stop the rest of the tick.
          this.logger.warn("Crawl failed", {
            companyId: company.id,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } finally {
      this.crawling = false;
    }
  }

  /** Retention sweep: system jobs nobody tracks, stale for 30 days. */
  @Cron("0 3 * * *")
  public async runSweep(): Promise<void> {
    if (isAppMode()) return;

    const cutoff = Date.now() - RETENTION_MS;
    // shortcut: this loads every system job with its description; add a column
    // projection to the DB layer before boards make the table large.
    const candidates = await this.db.findAllByColumn("jobs", {
      filter: { userId: null },
    });
    const stale = candidates.filter((job) =>
      job.closedAt
        ? job.closedAt.getTime() < cutoff
        : (job.state === "none" || job.state === "failed") &&
          job.stateChangedAt.getTime() < cutoff,
    );
    if (stale.length === 0) return;

    const tracked = await this.db.findAllByColumn("tracked_jobs", {
      filter: { jobId: stale.map((job) => job.id) },
    });
    const trackedIds = new Set(tracked.map((track) => track.jobId));

    for (const job of stale) {
      if (trackedIds.has(job.id)) continue;

      try {
        await this.db.withTransaction(async (transaction) => {
          await this.db.delete(
            "jobs",
            { id: job.id, userId: null },
            false,
            transaction,
          );
        });
      } catch (error) {
        // The FK is deferred, so a track created after the fetch fails at
        // commit; that job is simply kept for the next sweep.
        this.logger.warn("Sweep kept a job that gained a track", {
          jobId: job.id,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /**
   * One crawl of one company. `force` bypasses `enabled` and the close guard;
   * failures are recorded on the company. Scheduled crawls swallow the error;
   * `rethrow` (manual crawls) surfaces it to the HTTP caller.
   */
  public async crawlCompany(
    companyId: number,
    options: { force?: boolean; rethrow?: boolean } = {},
  ): Promise<void> {
    // TODO: in app mode this makes the manual crawl route return HTTP 204
    // without doing any work; report crawling as unavailable or hide the route.
    if (isAppMode()) return;
    if (this.running.has(companyId)) {
      if (options.rethrow) {
        throw new ConflictException(
          "A crawl is already running for this company",
        );
      }
      return;
    }

    // Claim the slot before the first await: two callers (manual + tick) would
    // otherwise both pass the check and crawl the same company twice.
    this.running.add(companyId);
    let company: TCompany | null = null;
    try {
      company = await this._crawlTarget(companyId, options);
      if (!company) return;
      await this._runCrawl(companyId, company, options.force === true);
    } catch (error) {
      await this._handleCrawlError(
        companyId,
        company,
        error,
        options.rethrow === true,
      );
    } finally {
      this.running.delete(companyId);
    }
  }

  private async _crawlTarget(
    companyId: number,
    options: { force?: boolean; rethrow?: boolean },
  ): Promise<TCompany | null> {
    const company = await this._findCompany(companyId);
    if (!company) {
      if (options.rethrow) throw new NotFoundException("Company not found");
      return null;
    }
    if (!company.provider) {
      if (options.rethrow) {
        throw new BadRequestException("Company has no provider");
      }
      return null;
    }
    if (options.rethrow) {
      const problem = this._sourceProblem(company);
      if (problem) throw new BadRequestException(problem);
    }
    if (!company.enabled && !options.force) return null;
    return company;
  }

  private async _runCrawl(
    companyId: number,
    company: TCompany,
    force: boolean,
  ): Promise<void> {
    // The tick resolves the owner once for the whole run; a manual crawl that
    // arrives before it resolves them itself.
    if (!this.ai.isResolved()) await this.ai.refresh();
    this.lastAttempt.set(companyId, Date.now());
    const listing = await this._loadListing(company);
    // The admin may have switched the source while the fetch was in flight;
    // writing this listing would overwrite the new source with the old one.
    const current = await this._findCompany(companyId);
    if (!current || !this._sameSource(company, current)) {
      this.logger.warn("Crawl discarded: the source changed mid-crawl", {
        companyId,
      });
      return;
    }
    const guarded = await this._applyListing(company, listing, force);
    // The listing write cleared `crawl_error`, so its drain-reason cache is
    // stale: drop it or the next identical drain error is suppressed.
    this.drain.clearError(companyId);
    this._resetSourceHost(company);

    // A guard trip wrote the admin's "force a crawl" prompt; a drain error
    // must not replace it. The minute tick drains any new jobs anyway.
    if (guarded) return;
    // A drain failure must not overwrite the crawl result with its own error.
    try {
      await this.drain.drainCompany(company);
    } catch (error) {
      this.logger.warn("Drain after crawl failed", {
        companyId,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async _handleCrawlError(
    companyId: number,
    company: TCompany | null,
    error: unknown,
    rethrow: boolean,
  ): Promise<void> {
    // Pause the host the company is configured to fetch, never the host a
    // redirect ended on, so `_dueCompanies` sees the same key.
    if (company && error instanceof CrawlFetchError && error.retryable) {
      this._pauseSourceHost(company, error);
    }
    // Request errors (missing company/source) are not crawl failures.
    if (!(error instanceof HttpException)) {
      await this._recordCrawlError(companyId, error);
    }
    if (!rethrow) return;
    if (error instanceof HttpException) throw error;
    throw new BadGatewayException(
      error instanceof Error ? error.message : "Crawl failed",
    );
  }

  private _pauseSourceHost(company: TCompany, error: CrawlFetchError): void {
    const host = this._sourceHost(company);
    // Every ATS board shares one provider host: pausing it on one board's
    // timeout would stall every company on that provider. Only a rate
    // limit is provider-wide; the rest fall to the per-company backoff.
    const shared = atsHost(company.provider, company.atsBoardId) !== null;
    if (host && (!shared || error.status === 429)) {
      this.hostPause.pause(host, error.retryAfterMs);
    }
  }

  /** Why a manual crawl cannot start, or null when the source is configured. */
  private _sourceProblem(company: TCompany): string | null {
    if (company.provider === "scrape") {
      return company.careerPageUrl ? null : "Company has no career page URL";
    }
    if (company.provider === "json") {
      return company.apiUrl && company.apiMapping
        ? null
        : "Company has no valid JSON API source";
    }
    return ATS_BOARD_ID_REGEX.test(company.atsBoardId ?? "")
      ? null
      : "Company has no valid ATS board id";
  }

  /** The host the company is configured to fetch; the host-pause key. */
  private _sourceHost(company: TCompany): string | null {
    const url =
      company.provider === "scrape"
        ? company.careerPageUrl
        : company.provider === "json"
          ? company.apiUrl
          : null;

    if (company.provider === "scrape" || company.provider === "json") {
      if (!url) return null;
      try {
        return new URL(url).hostname;
      } catch {
        return null;
      }
    }

    return atsHost(company.provider, company.atsBoardId);
  }

  private _resetSourceHost(company: TCompany): void {
    const host = this._sourceHost(company);
    if (host) this.hostPause.reset(host);
  }

  /** The fields that define which source a crawl fetched. */
  private _sameSource(a: TCompany, b: TCompany): boolean {
    return (
      a.provider === b.provider &&
      a.careerPageUrl === b.careerPageUrl &&
      a.apiUrl === b.apiUrl &&
      a.atsBoardId === b.atsBoardId &&
      a.allowedHost === b.allowedHost &&
      JSON.stringify(a.apiMapping) === JSON.stringify(b.apiMapping)
    );
  }

  private async _findCompany(companyId: number): Promise<TCompany | null> {
    try {
      return await this.db.findById("companies", companyId);
    } catch {
      return null;
    }
  }

  private async _dueCompanies(): Promise<TCompany[]> {
    // shortcut: whole rows, including `feed`/`research_dossier`; filter or
    // project in SQL once the company table stops fitting in memory.
    const companies = await this.db.findAllByColumn("companies");
    const now = Date.now();
    const cutoff = now - CRAWL_CADENCE_MS;

    return companies.filter((company) => {
      if (!company.enabled || !company.provider) return false;
      const host = this._sourceHost(company);
      // A paused source host retries when the ladder step expires, not on
      // every tick; the 6h failure backoff is not the only gate.
      if (host && this.hostPause.isPaused(host)) return false;
      // A company that was never crawled is due immediately.
      if (company.crawledAt && company.crawledAt.getTime() >= cutoff) {
        return false;
      }

      // Failures leave `crawledAt` untouched, so they need their own backoff
      // or a broken board would be retried on every tick.
      const lastAttempt = this.lastAttempt.get(company.id);
      return !(
        company.crawlError &&
        lastAttempt !== undefined &&
        now - lastAttempt < CRAWL_FAILURE_BACKOFF_MS
      );
    });
  }

  private async _loadListing(company: TCompany): Promise<ILoadedListing> {
    if (company.provider === "scrape") {
      return this._loadScrapedListing(company);
    }
    if (company.provider === "json") {
      const { items, complete } = await fetchJsonListing(company);
      const allowed = this._allowedJsonItems(company, items);
      // A page cap or a failed page AND a dropped row both mean the listing is
      // a partial view: counting the missing rows as misses would close jobs.
      return this._toListing(
        allowed,
        complete && allowed.length === items.length,
      );
    }

    const { items, complete } = await fetchAtsListing(company);

    // A dropped row means the board is a partial view: counting the missing
    // rows as misses would close jobs that are still listed.
    return this._toListing(items, complete);
  }

  /**
   * A JSON feed is admin-configured, but its rows are still remote input: a
   * compromised API must not be able to push links from arbitrary hosts into
   * the feed. The API's own host, the company's career host and `allowedHost`
   * are trusted; scrape applies the same idea to its anchors.
   */
  private _allowedJsonItems(
    company: TCompany,
    items: TListingItem[],
  ): TListingItem[] {
    const sourceHosts = new Set<string>();
    for (const url of [company.apiUrl, company.careerPageUrl]) {
      if (!url) continue;
      try {
        sourceHosts.add(siteHost(new URL(url).hostname));
      } catch {
        // An unusable source URL is reported as a source problem already.
      }
    }

    const kept = items.filter((item) => {
      let host: string;
      try {
        host = new URL(item.url).hostname.toLowerCase();
      } catch {
        return false;
      }
      return (
        sourceHosts.has(siteHost(host)) ||
        hostMatches(host, company.allowedHost)
      );
    });

    if (kept.length < items.length) {
      this.logger.warn("JSON source listed jobs on unallowed hosts", {
        companyId: company.id,
        dropped: items.length - kept.length,
      });
    }
    if (kept.length === 0) {
      throw new CrawlFetchError(
        "JSON source listed no jobs on an allowed host; set an allowed host for this company",
      );
    }

    return kept;
  }

  private _toListing(
    rawItems: TListingItem[],
    complete = true,
  ): ILoadedListing {
    // Postgres text and jsonb both reject a NUL byte, and the feed, the hash
    // and the inserts share these values: clean once, at the boundary. Identity
    // fields are re-validated here because ATS, scrape and AI all feed this.
    const items = rawItems.map((item) => {
      const url = normalizeJobUrl(item.url);
      if (!url || url.length > MAX_URL_LENGTH) {
        throw new CrawlFetchError("Listing has an invalid job URL");
      }
      const externalId =
        item.externalId === null ? null : cleanText(item.externalId);
      if (externalId && externalId.length > MAX_EXTERNAL_ID_LENGTH) {
        throw new CrawlFetchError("Listing has an over-long external id");
      }

      return {
        ...item,
        externalId,
        url,
        title: cleanText(item.title),
        location: item.location === null ? null : cleanText(item.location),
        description:
          item.description === null ? null : cleanText(item.description),
      };
    });

    // A source can legitimately return more than the cap (a big board, a page
    // cap, or a scrape with many anchors). Failing the whole crawl loses every
    // refresh; truncating keeps the cap and never closes from the unseen tail.
    if (items.length > MAX_LINKS) {
      this.logger.warn("Listing truncated at the link cap", {
        total: items.length,
        cap: MAX_LINKS,
      });
      items.length = MAX_LINKS;
      complete = false;
    }

    return { items, hash: hashListing(items), complete };
  }

  private async _loadScrapedListing(
    company: TCompany,
  ): Promise<ILoadedListing> {
    if (!company.careerPageUrl) {
      throw new CrawlFetchError("Company has no career page URL");
    }
    await this._assertRobotsAllowed(company, company.careerPageUrl);

    const page = await safeFetch(company.careerPageUrl, {
      // A redirect can land on a path robots.txt disallows.
      allowRedirect: (url) => this.robots.isAllowed(url),
    });
    const items = scrapeListing(page.text, page.url, company.allowedHost);
    if (items.length > 0) return this._toListing(items);
    return this._aiFallbackListing(company, page);
  }

  private async _assertRobotsAllowed(
    company: TCompany,
    url: string,
  ): Promise<void> {
    if (await this.robots.isAllowed(url)) return;
    // A 401/403 on robots.txt is a bot block, not a rule; say which.
    const host = this._sourceHost(company);
    throw new CrawlFetchError(
      (host ? this.robots.blockReason(host) : undefined) ??
        "robots.txt disallows crawling",
      { kind: "blocked" },
    );
  }

  private async _aiFallbackListing(
    company: TCompany,
    page: TFetchResult,
  ): Promise<ILoadedListing> {
    if (looksLikeSpaShell(page.text)) {
      if (company.pageKind !== "spa") {
        await this.db.update(
          "companies",
          { pageKind: "spa" },
          { id: company.id },
        );
      }
      throw new CrawlFetchError(
        "JS-rendered page: set an API URL for this company",
        { kind: "js_rendered" },
      );
    }

    // Deterministic zero: one AI fallback over every same-host link, never a
    // hash skip. Job-shaped anchors are empty here, so the candidate set is
    // built with `anyPath`; the AI gets sanitized text, not raw markup.
    if (!this.ai.isAvailable()) {
      throw new CrawlFetchError("AI unavailable", {
        kind: "ai_unavailable",
      });
    }

    const pageText = htmlToText(page.text, MAX_AI_INPUT_LENGTH);
    const anchors = extractAnchors(
      page.text,
      page.url,
      true,
      company.allowedHost,
    );
    const aiItems = await this.ai.extractListing(pageText, anchors);
    if (!aiItems.ok) {
      throw aiItems.retryable
        ? new CrawlFetchError("AI unavailable", { kind: "ai_unavailable" })
        : new CrawlFetchError("No job listings found on the career page", {
            kind: "no_candidates",
          });
    }
    if (aiItems.value.items.length === 0) {
      throw new CrawlFetchError("No job listings found on the career page", {
        kind: "no_candidates",
      });
    }
    const complete =
      // A page longer than the AI input cap is cut: the model never sees the
      // tail, so a job listed there is missing from the listing, not gone.
      pageText.length < MAX_AI_INPUT_LENGTH &&
      anchors.length <= MAX_AI_ANCHORS &&
      // The model was told to return at most this many; hitting the cap may
      // mean it dropped jobs it saw, whatever survived the URL filter.
      !aiItems.value.atCap;
    return this._toListing(aiItems.value.items, complete);
  }

  /**
   * Diffs the listing against the stored jobs.
   */
  private async _applyListing(
    company: TCompany,
    listing: ILoadedListing,
    force: boolean,
  ): Promise<boolean> {
    // Always diff the freshly fetched items: the stored feed omits descriptions, so using it on a hash match would discard them.
    const items = listing.items;

    const existing = await this.db.findAllByColumn("jobs", {
      filter: { companyId: company.id, userId: null },
    });
    const { updates, inserts, matchedIds } = this._planUpserts(
      company,
      existing,
      items,
      force,
    );

    // An admin who confirmed the change (`force`) may also confirm a large
    // import, such as an ATS migration that changed every external id.
    if (
      !force &&
      company.crawledAt &&
      inserts.length > MAX_NEW_JOBS_PER_CRAWL
    ) {
      throw new CrawlFetchError(
        `Crawl would insert ${inserts.length} new jobs, over the ${MAX_NEW_JOBS_PER_CRAWL} cap`,
      );
    }

    const openCount = existing.filter((job) => !job.closedAt).length;
    // A capped AI listing is partial: an absent job may still be on the page,
    // so never count a miss or close anything from an incomplete listing.
    const misses = listing.complete
      ? existing
          .filter((job) => !job.closedAt && !matchedIds.has(job.id))
          .map((job) => ({ id: job.id, missedCrawls: job.missedCrawls + 1 }))
      : [];
    const closeCount = misses.filter(
      (miss) => miss.missedCrawls >= MISSED_CRAWLS_BEFORE_CLOSE,
    ).length;
    const guarded =
      !force &&
      openCount >= CLOSE_GUARD_MIN_OPEN &&
      closeCount > openCount * CLOSE_GUARD_RATIO;

    const now = new Date();

    await this.db.withTransaction(async (transaction) => {
      for (const { id, data } of updates) {
        await this.db.update("jobs", data, { id }, transaction);
      }
      if (inserts.length > 0) {
        await this.db.createMany("jobs", inserts, transaction);
      }
      for (const miss of misses) {
        const close =
          !guarded && miss.missedCrawls >= MISSED_CRAWLS_BEFORE_CLOSE;
        await this.db.update(
          "jobs",
          close
            ? { missedCrawls: miss.missedCrawls, closedAt: now }
            : { missedCrawls: miss.missedCrawls },
          { id: miss.id },
          transaction,
        );
      }

      // A guard trip writes the error only: no feed, hash or crawledAt, so the
      // next crawl re-diffs instead of hash-matching and hiding the problem.
      await this.db.update(
        "companies",
        guarded
          ? {
              crawlError: `Close guard tripped: ${closeCount} of ${openCount} open jobs would close. Force a crawl to confirm.`,
              failureKind: "close_guard",
            }
          : {
              feed: toFeed(items),
              hash: listing.hash,
              crawledAt: now,
              crawlError: null,
              failureKind: null,
              // A page that now yields jobs is not a JS shell any more.
              pageKind: null,
            },
        { id: company.id },
        transaction,
      );
    });

    return guarded;
  }

  private _planUpserts(
    company: TCompany,
    existing: TJob[],
    items: TListingItem[],
    requeueFailed: boolean,
  ): IUpsertPlan {
    const isScrape = company.provider === "scrape";
    const byExternalId = new Map<string, TJob>();
    const byUrl = new Map<string, TJob>();
    for (const job of existing) {
      if (job.externalId && job.provider === company.provider) {
        byExternalId.set(job.externalId, job);
      }
      if (job.url) byUrl.set(job.url, job);
    }

    const feedExternalIds = new Set(
      items
        .map((item) => item.externalId)
        .filter((externalId): externalId is string => externalId !== null),
    );
    const updates: { id: string; data: Partial<TJobInsert> }[] = [];
    const inserts: TJobInsert[] = [];
    const matchedIds = new Set<string>();
    const seenUrls = new Set<string>();
    const seenExternalIds = new Set<string>();
    const now = new Date();

    for (const item of items) {
      this._checkFeedItem(item, isScrape, seenUrls, seenExternalIds);
      const planned = this._planItem(
        company,
        item,
        isScrape,
        { byExternalId, byUrl, feedExternalIds },
        requeueFailed,
        now,
      );
      if (planned.matchedId) matchedIds.add(planned.matchedId);
      if (planned.update) updates.push(planned.update);
      if (planned.insert) inserts.push(planned.insert);
    }

    return { updates, inserts, matchedIds };
  }

  private _planItem(
    company: TCompany,
    item: TListingItem,
    isScrape: boolean,
    lookup: {
      byExternalId: Map<string, TJob>;
      byUrl: Map<string, TJob>;
      feedExternalIds: Set<string>;
    },
    requeueFailed: boolean,
    now: Date,
  ): {
    matchedId: string | null;
    update: { id: string; data: Partial<TJobInsert> } | null;
    insert: TJobInsert | null;
  } {
    const match = isScrape
      ? lookup.byUrl.get(item.url)
      : item.externalId
        ? lookup.byExternalId.get(item.externalId)
        : undefined;
    // The partial (company_id, url) unique covers ATS too: a URL that
    // belongs to a different system job fails the crawl, never duplicates.
    const collision = lookup.byUrl.get(item.url);
    if (collision && collision.id !== match?.id) {
      const adopted = this._adoptCollision(
        collision,
        match,
        company,
        item,
        isScrape,
        lookup.feedExternalIds,
        now,
      );
      return { matchedId: adopted.id, update: adopted, insert: null };
    }
    if (match) {
      const data = this._matchedUpdate(
        match,
        item,
        isScrape,
        requeueFailed,
        now,
      );
      return {
        matchedId: match.id,
        update: data ? { id: match.id, data } : null,
        insert: null,
      };
    }
    return {
      matchedId: null,
      update: null,
      insert: this._insertFromItem(company, item, isScrape, now),
    };
  }

  private _checkFeedItem(
    item: TListingItem,
    isScrape: boolean,
    seenUrls: Set<string>,
    seenExternalIds: Set<string>,
  ): void {
    if (!isScrape && !item.externalId) {
      throw new CrawlFetchError("ATS listing is missing an external id");
    }
    if (seenUrls.has(item.url)) {
      throw new CrawlFetchError(`Listing repeats the URL ${item.url}`);
    }
    seenUrls.add(item.url);
    if (!isScrape && item.externalId) {
      if (seenExternalIds.has(item.externalId)) {
        throw new CrawlFetchError(
          `Listing repeats the external id ${item.externalId}`,
        );
      }
      seenExternalIds.add(item.externalId);
    }
  }

  private _adoptCollision(
    collision: TJob,
    match: TJob | undefined,
    company: TCompany,
    item: TListingItem,
    isScrape: boolean,
    feedExternalIds: Set<string>,
    now: Date,
  ): { id: string; data: Partial<TJobInsert> } {
    // A re-listed job (or a provider switch) can reuse the URL of a row
    // that is leaving the feed. That row keeps the URL after it closes, so
    // deferring the insert would hit the unique index forever; adopt the
    // row instead and keep its tracks.
    const leaving =
      collision.externalId === null ||
      collision.provider !== company.provider ||
      !feedExternalIds.has(collision.externalId);
    if (isScrape || match || !leaving) {
      throw new CrawlFetchError(
        `Job URL ${item.url} already belongs to another system job`,
      );
    }
    return {
      id: collision.id,
      data: {
        externalId: item.externalId,
        provider: company.provider,
        title: item.title,
        location: item.location,
        description: item.description,
        state: item.description ? "ok" : "none",
        stateChangedAt: now,
        missedCrawls: 0,
        closedAt: null,
      },
    };
  }

  private _matchedUpdate(
    match: TJob,
    item: TListingItem,
    isScrape: boolean,
    requeueFailed: boolean,
    now: Date,
  ): Partial<TJobInsert> | null {
    // Only write what changed: a full-table rewrite every crawl also bumps
    // `updatedAt` for jobs nothing happened to.
    const data: Partial<TJobInsert> = {};
    if (match.missedCrawls !== 0) data.missedCrawls = 0;
    if (match.closedAt) data.closedAt = null;
    if (!isScrape) this._applyMatchedAtsFields(data, match, item, now);
    // A manual "Crawl now" also retries failed drains for jobs still in
    // the listing; the drain then works through them at its own pace.
    if (requeueFailed && match.state === "failed") {
      if (item.description) {
        data.description = item.description;
        data.state = "ok";
      } else {
        data.state = "none";
      }
      data.stateChangedAt = now;
    }
    return Object.keys(data).length > 0 ? data : null;
  }

  private _applyMatchedAtsFields(
    data: Partial<TJobInsert>,
    match: TJob,
    item: TListingItem,
    now: Date,
  ): void {
    if (match.url !== item.url) data.url = item.url;
    if (match.title !== item.title) data.title = item.title;
    if (match.location !== item.location) data.location = item.location;
    // A description that arrived with the listing saves the drain a
    // fetch; an existing AI description is never overwritten.
    if (item.description && match.state === "none") {
      data.description = item.description;
      data.state = "ok";
      data.stateChangedAt = now;
    }
  }

  private _insertFromItem(
    company: TCompany,
    item: TListingItem,
    isScrape: boolean,
    now: Date,
  ): TJobInsert {
    return {
      companyId: company.id,
      companyName: company.name,
      provider: company.provider,
      // Scrape matches by URL; a JSON-LD identifier is not stable and the
      // (company, provider, external_id) unique would fail the whole crawl.
      externalId: isScrape ? null : item.externalId,
      url: item.url,
      title: item.title,
      location: item.location,
      description: item.description,
      userId: null,
      state: item.description ? "ok" : "none",
      stateChangedAt: now,
    };
  }

  private async _recordCrawlError(
    companyId: number,
    error: unknown,
  ): Promise<void> {
    const message = (error instanceof Error ? error.message : String(error))
      .replace(/[\u0000-\u001f]+/gu, " ")
      .trim()
      .slice(0, MAX_CRAWL_ERROR_LENGTH);

    this.logger.warn("Crawl failed", { companyId, message });
    // A drain success must not wipe this error later: it forgets its own reason.
    this.drain.clearError(companyId);
    // Silent: the company may have been deleted mid-crawl, and a failed recording must not escape and abort the scheduled loop.
    await this.db.update(
      "companies",
      {
        crawlError: message,
        failureKind:
          error instanceof CrawlFetchError && error.kind
            ? error.kind
            : "fetch_failed",
      },
      { id: companyId },
      undefined,
      true,
    );
  }
}
