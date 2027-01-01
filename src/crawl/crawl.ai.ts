import { createGoogle } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { Injectable, Logger, NotFoundException } from "@nestjs/common";
import { generateText } from "ai";
import { z } from "zod";

import { normalizeJobUrl } from "@/src/common/url";
import type { TApiKeyProvider } from "@/src/database/database.types";
import { ApiKeyService } from "@/src/gen-ai/api-key/api-key.service";
import {
  PROVIDER_CONFIG,
  googleProviderOptions,
  providerBaseUrl,
  sanitizeForTag,
} from "@/src/gen-ai/gen-ai.constants";
import { safeProviderFetch } from "@/src/gen-ai/provider-url";
import { PROFILE_WORK_TYPES } from "@/src/profile/profile.dto";

import type { ICrawlAiCandidate, ICrawlAiOwner } from "./crawl.ai-owner";
import { CrawlAiOwnerService } from "./crawl.ai-owner";
import {
  AI_BACKOFF_MS,
  AI_LISTING_PROMPT,
  AI_MAPPING_PROMPT,
  AI_MAX_OUTPUT_TOKENS,
  AI_PAGE_PROMPT,
  AI_REQUEST_TIMEOUT_MS,
  MAX_AI_ANCHORS,
  MAX_AI_INPUT_LENGTH,
  MAX_AI_LISTING_JOBS,
  MAX_DESCRIPTION_LENGTH,
  MAX_EXPERIENCE_YEARS,
  MAX_AI_TOPICS,
  MAX_LOCATION_LENGTH,
  MAX_ROLE_LENGTH,
  MAX_SALARY,
  MAX_TITLE_LENGTH,
  MAX_TOPIC_LENGTH,
  cleanText,
} from "./crawl.constants";
import type { TListingItem } from "./crawl.constants";
import { apiMappingSchema } from "./crawl.json";
import type { IApiMapping } from "./crawl.json";
import type { TAnchor } from "./crawl.scrape";

const listingSchema = z.object({
  jobs: z.array(
    z.object({
      url: z.string(),
      title: z.string(),
      location: z.string().nullish(),
    }),
  ),
});

const pageExtractionSchema = z.object({
  // `.catch(null)` keeps one malformed field (a "120,000" string, say) from
  // failing the whole extraction and losing the description with it.
  description: z.string().nullish().catch(null),
  roleName: z.string().nullish().catch(null),
  topicNames: z.array(z.string()).nullish().catch(null),
  // Kept lenient: a model that answers "Remote." or "USD $" must not fail the
  // whole job. Unknown values are dropped during normalization.
  workType: z.string().nullish().catch(null),
  salaryLower: z.number().nullish().catch(null),
  salaryUpper: z.number().nullish().catch(null),
  currency: z.string().nullish().catch(null),
  experienceRequired: z.number().nullish().catch(null),
  deadline: z.string().nullish().catch(null),
});

export type TWorkType = (typeof PROFILE_WORK_TYPES)[number];

/**
 * Untrusted text (a scraped page, an admin's API payload) must not be able to
 * close the tag that delimits it, or it can talk its way into the prompt.
 */
const fence = (tag: string, body: string): string =>
  `<${tag}>\n${sanitizeForTag(body, tag)}\n</${tag}>`;

/** Jobs found on a listing page, plus whether the model hit its job cap. */
export interface TListingExtraction {
  items: TListingItem[];
  atCap: boolean;
}

/** Structured data one job posting page yields. */
export interface TPageExtraction {
  description: string | null;
  roleName: string | null;
  topicNames: string[];
  workType: TWorkType | null;
  salaryLower: number | null;
  salaryUpper: number | null;
  currency: string | null;
  experienceRequired: number | null;
  deadline: Date | null;
}

const trimmed = (value?: string | null): string | null => {
  // Postgres text rejects NUL, and the model can echo one from the page.
  const text = value ? cleanText(value).trim() : "";
  return text || null;
};

/** Whole, non-negative numbers only; a hallucinated 1e12 is not a salary. */
const boundedOf = (
  value: number | null | undefined,
  max: number,
): number | null =>
  value !== null &&
  value !== undefined &&
  Number.isFinite(value) &&
  value >= 0 &&
  value <= max
    ? Math.round(value)
    : null;

const salaryOf = (value?: number | null): number | null =>
  boundedOf(value, MAX_SALARY);

const experienceOf = (value?: number | null): number | null =>
  boundedOf(value, MAX_EXPERIENCE_YEARS);

/** A year-less date ("March 5") parses as 2001, never as this year's deadline. */
const ISO_DATE_PREFIX = /^\d{4}-\d{2}-\d{2}/u;

const deadlineOf = (value?: string | null): Date | null => {
  const text = trimmed(value);
  if (!text || !ISO_DATE_PREFIX.test(text)) return null;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
};

/** The job contract stores a 3-letter ISO 4217 code, nothing else. */
const CURRENCY_CODE = /^[A-Z]{3}$/u;

export const normalizePageExtraction = (
  raw: z.infer<typeof pageExtractionSchema>,
): TPageExtraction => {
  const description = trimmed(raw.description);

  const roleName = trimmed(raw.roleName)?.slice(0, MAX_ROLE_LENGTH) ?? null;

  const seen = new Set<string>();
  const topicNames: string[] = [];
  for (const name of raw.topicNames ?? []) {
    const topic = trimmed(name)?.slice(0, MAX_TOPIC_LENGTH);
    const key = topic?.toLowerCase();
    if (!topic || !key || seen.has(key)) continue;
    seen.add(key);
    topicNames.push(topic);
    if (topicNames.length === MAX_AI_TOPICS) break;
  }

  const workType =
    PROFILE_WORK_TYPES.find(
      (candidate) => candidate === raw.workType?.trim().toLowerCase(),
    ) ?? null;

  const salaryLower = salaryOf(raw.salaryLower);
  const salaryUpper = salaryOf(raw.salaryUpper);
  // A crossed pair is a hallucination: keep neither rather than store a range
  // the job DTOs would reject.
  const salaryValid =
    salaryLower === null || salaryUpper === null || salaryUpper >= salaryLower;
  const currency = trimmed(raw.currency)?.toUpperCase() ?? null;

  return {
    description: description
      ? description.slice(0, MAX_DESCRIPTION_LENGTH)
      : null,
    roleName,
    topicNames,
    workType,
    salaryLower: salaryValid ? salaryLower : null,
    salaryUpper: salaryValid ? salaryUpper : null,
    currency: currency && CURRENCY_CODE.test(currency) ? currency : null,
    experienceRequired: experienceOf(raw.experienceRequired),
    deadline: deadlineOf(raw.deadline),
  };
};

export type TCrawlAiResult<T> =
  { ok: true; value: T } | { ok: false; retryable: boolean };

export type TCrawlAiReason =
  "ok" | "no-admin" | "no-key" | "key-rejected" | "paused";

export interface ICrawlAiStatus {
  enabled: boolean;
  pausedUntil: string | null;
  ownerEmail: string | null;
  provider: TApiKeyProvider | null;
  model: string | null;
  reason: TCrawlAiReason;
}

interface ISkipState {
  keyId: string;
  updatedAt: number;
  rejected: boolean;
  pausedUntil: number | null;
  backoffStep: number;
}

const PAUSED = Symbol("paused");

const errorStatus = (error: unknown): number | undefined => {
  if (typeof error !== "object" || error === null) return undefined;
  return (
    (error as { status?: number }).status ??
    (error as { statusCode?: number }).statusCode
  );
};

const isRateLimited = (error: unknown): boolean => errorStatus(error) === 429;

/**
 * Anything that is not an explicit 4xx is worth retrying: 5xx, timeouts and
 * network errors all come back on a later tick. A 4xx (bad key, bad prompt)
 * will not, so those still fail the job.
 */
const isTransient = (error: unknown): boolean => {
  const status = errorStatus(error);
  return status === undefined || status >= 500;
};

/** A provider error body can echo key material, so only these fields are logged. */
const errorCode = (error: unknown): string | undefined => {
  if (typeof error !== "object" || error === null) return undefined;
  const direct = (error as { code?: unknown }).code;
  if (typeof direct === "string") return direct;
  const nested = (error as { data?: { error?: { code?: unknown } } }).data
    ?.error?.code;
  return typeof nested === "string" ? nested : undefined;
};

const errorBody = (error: unknown): string => {
  if (typeof error !== "object" || error === null) return "";
  const { message, responseBody, data } = error as Record<string, unknown>;
  const parts = [
    typeof message === "string" ? message : "",
    typeof responseBody === "string" ? responseBody : "",
  ];
  try {
    if (data !== undefined) parts.push(JSON.stringify(data));
  } catch {
    // An unstringifiable payload cannot name an invalid key either.
  }
  return parts.join("\n");
};

/**
 * Google names the reset window in the quota id (`...PerDay...`).
 *
 * Only a 429 names a quota window at all: a 5xx that happens to say "daily" is
 * a server error, not a limit, and must not park the key until midnight.
 * OpenAI's `insufficient_quota` is a billing state, not a daily window: it
 * does not reset at midnight, so it takes the normal backoff ladder instead.
 */
const DAILY_QUOTA_PATTERN = /per[\s_-]?day|daily/iu;

const isDailyQuotaExhausted = (error: unknown): boolean =>
  DAILY_QUOTA_PATTERN.test(errorBody(error));

const isInvalidKey = (error: unknown): boolean => {
  const status = errorStatus(error);
  if (status === 401 || status === 403) return true;
  return (
    status === 400 &&
    /API_KEY_INVALID|api key not valid/iu.test(errorBody(error))
  );
};

const parseJson = <T>(text: string, schema: z.ZodType<T>): T | null => {
  const trimmed = text
    .trim()
    .replace(/^```(?:json)?\s*/iu, "")
    .replace(/\s*```$/u, "");

  try {
    const parsed = schema.safeParse(JSON.parse(trimmed));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

const pacificOffsetMs = (date: Date): number => {
  const label =
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Los_Angeles",
      timeZoneName: "longOffset",
    })
      .formatToParts(date)
      .find((part) => part.type === "timeZoneName")?.value ?? "GMT-08:00";
  const match = /GMT([+-])(\d{2}):(\d{2})/u.exec(label);
  if (!match) return 0;

  const sign = match[1] === "-" ? -1 : 1;
  return sign * (Number(match[2]) * 60 + Number(match[3])) * 60_000;
};

/**
 * Next midnight Pacific Time as a UTC instant. Google's free-tier daily quota
 * resets at midnight PT, so the pause follows that clock and not UTC: pausing
 * to UTC midnight would either idle AI for hours or resume into the same
 * exhausted window. `America/Los_Angeles` is the IANA id for PT (PST/PDT).
 */
export const nextMidnightPacific = (now: Date = new Date()): Date => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const part = (type: string) =>
    Number(parts.find((entry) => entry.type === type)?.value);

  const localMidnight = Date.UTC(
    part("year"),
    part("month") - 1,
    part("day") + 1,
  );

  // Two passes so a DST change on the target day does not shift the result.
  const firstPass = localMidnight - pacificOffsetMs(new Date(localMidnight));
  return new Date(localMidnight - pacificOffsetMs(new Date(firstPass)));
};

/**
 * Crawler AI on the owner admin's active `api_key` rows: one candidate per
 * provider, `GEN_AI_PROVIDERS` order, key material read per call. Pause and
 * rejection state is in memory and per key id, so it never blocks interactive
 * AI and one bad key does not disable the others.
 */
@Injectable()
export class CrawlAiService {
  private readonly logger = new Logger(CrawlAiService.name);
  private readonly skip = new Map<string, ISkipState>();
  private owner: ICrawlAiOwner | null | undefined;
  private candidates: ICrawlAiCandidate[] = [];

  public constructor(
    private readonly ownerService: CrawlAiOwnerService,
    private readonly apiKeys: ApiKeyService,
  ) {}

  /** Re-resolves the owner and its candidate keys. Call once per run. */
  public async refresh(): Promise<void> {
    // Resolve into locals and publish both together: a concurrent reader must
    // never see the new owner with the previous owner's keys.
    const owner = await this.ownerService.resolveOwner();
    const candidates = owner
      ? await this.ownerService.candidates(owner.id)
      : [];
    this.owner = owner;
    this.candidates = candidates;

    const live = new Set(candidates.map(({ keyId }) => keyId));
    for (const keyId of this.skip.keys()) {
      if (!live.has(keyId)) this.skip.delete(keyId);
    }
  }

  public isEnabled(): boolean {
    return (
      this.owner !== null &&
      this.owner !== undefined &&
      this.candidates.length > 0
    );
  }

  /** True once the owner and its candidate keys have been resolved. */
  public isResolved(): boolean {
    return this.owner !== undefined;
  }

  /** At least one candidate is neither rejected nor paused. */
  public isAvailable(now: number = Date.now()): boolean {
    return this.candidates.some((candidate) => {
      const state = this._entry(candidate);
      return !state.rejected && !this._paused(state, now);
    });
  }

  /** Every candidate is paused (not merely rejected). */
  public isPaused(now: number = Date.now()): boolean {
    return (
      this.candidates.length > 0 &&
      this.candidates.every((candidate) => {
        const state = this._entry(candidate);
        return !state.rejected && this._paused(state, now);
      })
    );
  }

  public async status(now: Date = new Date()): Promise<ICrawlAiStatus> {
    const owner = await this.ownerService.resolveOwner();
    if (!owner) {
      return {
        enabled: false,
        pausedUntil: null,
        ownerEmail: null,
        provider: null,
        model: null,
        reason: "no-admin",
      };
    }

    const candidates = await this.ownerService.candidates(owner.id);
    if (candidates.length === 0) {
      return {
        enabled: false,
        pausedUntil: null,
        ownerEmail: owner.email,
        provider: null,
        model: null,
        reason: "no-key",
      };
    }

    const at = now.getTime();
    const states = candidates.map((candidate) => ({
      candidate,
      state: this._entry(candidate),
    }));
    const available = states.find(
      ({ state }) => !state.rejected && !this._paused(state, at),
    );
    const first = candidates[0];

    if (available) {
      return {
        enabled: true,
        pausedUntil: null,
        ownerEmail: owner.email,
        provider: available.candidate.provider,
        model: modelOf(available.candidate),
        reason: "ok",
      };
    }

    const paused = states.filter(({ state }) => this._paused(state, at));
    if (states.every(({ state }) => state.rejected)) {
      return {
        enabled: false,
        pausedUntil: null,
        ownerEmail: owner.email,
        provider: first.provider,
        model: modelOf(first),
        reason: "key-rejected",
      };
    }

    return {
      enabled: false,
      pausedUntil:
        paused.length > 0
          ? new Date(
              Math.min(...paused.map(({ state }) => state.pausedUntil ?? 0)),
            ).toISOString()
          : null,
      ownerEmail: owner.email,
      provider: first.provider,
      model: modelOf(first),
      reason: "paused",
    };
  }

  /** Listing fallback. Output URLs must already exist in the anchor set. */
  public async extractListing(
    pageText: string,
    anchors: TAnchor[],
  ): Promise<TCrawlAiResult<TListingExtraction>> {
    if (anchors.length === 0) return { ok: false, retryable: false };

    // Titles travel with the URLs: the model cannot map a job title to a bare
    // URL, and the page text is sanitized so the anchor text may be all it has.
    const visible = anchors.slice(0, MAX_AI_ANCHORS);
    const allowed = visible
      .map(({ url, title }) => `${url}\t${title}`)
      .join("\n");
    const result = await this._generate(
      listingSchema,
      `${AI_LISTING_PROMPT}\n\n${fence("allowed_urls", allowed)}\n\n${fence(
        "page_text",
        pageText.slice(0, MAX_AI_INPUT_LENGTH),
      )}`,
    );
    if (!result.ok) return result;

    // Only the URLs the model was shown are acceptable: the anchor tail was
    // never in its prompt, so a match there can only be an invention.
    const allowedUrls = new Set(visible.map(({ url }) => url));
    const items: TListingItem[] = [];
    const seen = new Set<string>();

    for (const job of result.value.jobs) {
      const url = normalizeJobUrl(job.url);
      if (!url || !allowedUrls.has(url) || seen.has(url)) continue;

      seen.add(url);
      items.push({
        externalId: null,
        url,
        title: job.title.slice(0, MAX_TITLE_LENGTH),
        location: job.location?.slice(0, MAX_LOCATION_LENGTH) ?? null,
        description: null,
      });
    }

    return {
      ok: true,
      value: {
        items,
        // The model was told to return at most this many: at the cap, it may
        // have dropped jobs it saw, so the listing is a partial view.
        atCap: result.value.jobs.length >= MAX_AI_LISTING_JOBS,
      },
    };
  }

  public async extractPage(
    pageText: string,
  ): Promise<TCrawlAiResult<TPageExtraction>> {
    const result = await this._generate(
      pageExtractionSchema,
      `${AI_PAGE_PROMPT}\n\n${fence(
        "page_text",
        pageText.slice(0, MAX_AI_INPUT_LENGTH),
      )}`,
    );
    if (!result.ok) return result;

    return { ok: true, value: normalizePageExtraction(result.value) };
  }

  /** One-time API mapping proposal; the admin previews and confirms it. */
  public async proposeMapping(
    sample: unknown,
  ): Promise<TCrawlAiResult<IApiMapping>> {
    let json: string;
    try {
      json = JSON.stringify(sample);
    } catch {
      return { ok: false, retryable: false };
    }

    const result = await this._generate(
      apiMappingSchema,
      `${AI_MAPPING_PROMPT}\n\n${fence(
        "api_sample",
        json.slice(0, MAX_AI_INPUT_LENGTH),
      )}`,
    );
    if (!result.ok) return result;

    return { ok: true, value: result.value };
  }

  private async _generate<T>(
    schema: z.ZodType<T>,
    prompt: string,
  ): Promise<TCrawlAiResult<T>> {
    if (this.owner === undefined) await this.refresh();
    // A concurrent refresh() (the crawl tick and the drain tick) can replace
    // the owner between awaits, so the loop uses the value captured here.
    const owner = this.owner;
    if (!owner || this.candidates.length === 0) {
      return { ok: false, retryable: true };
    }

    let sawPause = false;
    let sawHard = false;
    for (const candidate of this.candidates) {
      const cached = this._entry(candidate);
      if (cached.rejected) continue;
      if (this._paused(cached)) {
        sawPause = true;
        continue;
      }

      const outcome = await this._tryCandidate(
        candidate,
        schema,
        prompt,
        owner.id,
      );
      if (outcome === PAUSED) {
        sawPause = true;
        continue;
      }
      if (outcome === "hard") {
        sawHard = true;
        continue;
      }
      return { ok: true, value: outcome };
    }

    // A hard 4xx on every usable key fails the job; any pause stays retryable.
    return { ok: false, retryable: sawPause || !sawHard };
  }

  private async _tryCandidate<T>(
    candidate: ICrawlAiCandidate,
    schema: z.ZodType<T>,
    prompt: string,
    ownerId: string,
  ): Promise<T | "hard" | typeof PAUSED> {
    try {
      return await this.apiKeys.useApiKey(
        candidate.provider,
        async (creds) => {
          const state = this._entryFor(creds.id, creds.updatedAt.getTime());
          if (state.rejected || this._paused(state)) return PAUSED;

          return this._request(
            candidate.provider,
            creds,
            schema,
            prompt,
            state,
          );
        },
        ownerId,
      );
    } catch (error) {
      // Deleted mid-run (or never there): the next candidate gets the call.
      if (error instanceof NotFoundException) return PAUSED;
      throw error;
    }
  }

  private async _request<T>(
    provider: TApiKeyProvider,
    creds: { key: string; model: string | null; baseUrl: string | null },
    schema: z.ZodType<T>,
    prompt: string,
    state: ISkipState,
  ): Promise<T | "hard" | typeof PAUSED> {
    const config = PROVIDER_CONFIG[provider];
    const modelName = creds.model ?? config.defaultModel;
    const providerModel =
      config.sdk === "google"
        ? createGoogle({ apiKey: creds.key })(modelName)
        : createOpenAI({
            apiKey: creds.key,
            baseURL: providerBaseUrl(provider, creds.baseUrl),
            fetch: safeProviderFetch,
          })(modelName);

    try {
      const { text, finishReason } = await generateText({
        model: providerModel,
        prompt,
        maxOutputTokens: AI_MAX_OUTPUT_TOKENS,
        ...(googleProviderOptions(config.sdk, modelName)
          ? {
              providerOptions: googleProviderOptions(config.sdk, modelName),
            }
          : {}),
        // One call per attempt: the SDK's own retries would multiply a 429.
        maxRetries: 0,
        abortSignal: AbortSignal.timeout(AI_REQUEST_TIMEOUT_MS),
      });
      // A truncated reply is not the JSON the schema wants, so the job would
      // silently lose its enrichment. Say it happened.
      if (finishReason === "length") {
        this.logger.warn("Crawler AI output truncated", {
          provider,
          model: modelName,
        });
        return "hard";
      }
      const parsed = parseJson(text, schema);
      if (!parsed) return "hard";

      this.skip.delete(state.keyId);
      return parsed;
    } catch (error) {
      return this._handleFailure(provider, state, error);
    }
  }

  private _handleFailure(
    provider: TApiKeyProvider,
    state: ISkipState,
    error: unknown,
  ): "hard" | typeof PAUSED {
    this.logger.warn("Crawler AI request failed", {
      provider,
      status: errorStatus(error),
      code: errorCode(error),
    });

    if (isInvalidKey(error)) {
      state.rejected = true;
      state.pausedUntil = null;
      return PAUSED;
    }

    if (isRateLimited(error) || isTransient(error)) {
      // Only a 429 names a quota window; a 5xx that merely says "daily" is a
      // server error and takes the ordinary backoff ladder.
      if (isRateLimited(error) && isDailyQuotaExhausted(error)) {
        state.pausedUntil = nextMidnightPacific().getTime();
        state.backoffStep = 0;
      } else {
        this._pause(state);
      }
      return PAUSED;
    }

    return "hard";
  }

  private _pause(state: ISkipState): void {
    const delay =
      AI_BACKOFF_MS[Math.min(state.backoffStep, AI_BACKOFF_MS.length - 1)];
    state.backoffStep = Math.min(
      state.backoffStep + 1,
      AI_BACKOFF_MS.length - 1,
    );

    const until = Date.now() + delay;
    if (state.pausedUntil === null || until > state.pausedUntil) {
      state.pausedUntil = until;
    }
  }

  private _paused(state: ISkipState, now: number = Date.now()): boolean {
    return state.pausedUntil !== null && state.pausedUntil > now;
  }

  private _entry(candidate: ICrawlAiCandidate): ISkipState {
    return this._entryFor(candidate.keyId, candidate.updatedAt);
  }

  private _entryFor(keyId: string, updatedAt: number): ISkipState {
    const existing = this.skip.get(keyId);
    if (existing?.updatedAt === updatedAt) return existing;

    // A rotated/edited key starts clean: its old pause or rejection no longer
    // applies. The id is the key, `updatedAt` is the version.
    const fresh: ISkipState = {
      keyId,
      updatedAt,
      rejected: false,
      pausedUntil: null,
      backoffStep: 0,
    };
    this.skip.set(keyId, fresh);
    return fresh;
  }
}

const modelOf = (candidate: ICrawlAiCandidate): string =>
  candidate.model ?? PROVIDER_CONFIG[candidate.provider].defaultModel;
