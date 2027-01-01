import { createHash } from "node:crypto";

import { Logger } from "@nestjs/common";
import { z } from "zod";

import { normalizeJobUrl } from "@/src/common/url";

import {
  ATS_FETCH_DEADLINE_MS,
  ATS_MAX_BODY_BYTES,
  CRAWL_MAX_PAGES,
  MAX_DESCRIPTION_LENGTH,
  MAX_EXTERNAL_ID_LENGTH,
  MAX_LOCATION_LENGTH,
  MAX_TITLE_LENGTH,
} from "./crawl.constants";
import type { TListingItem } from "./crawl.constants";
import { CrawlFetchError, safeFetch } from "./crawl.safe-fetch";
import { htmlToTextOfEscaped } from "./crawl.scrape";

/** First rows and string length sent to the mapping model. */
export const MAPPING_SAMPLE_ITEMS = 2;
export const MAPPING_SAMPLE_STRING_LENGTH = 200;
export const API_PREVIEW_JOBS = 5;

const FORBIDDEN_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);

/** Plain dotted keys only: no JSONPath, no `eval`, no prototype walk. */
const fieldPath = z
  .string()
  .trim()
  .max(200)
  .refine(
    (value) =>
      !value.split(".").some((segment) => FORBIDDEN_SEGMENTS.has(segment)),
    "Invalid field path",
  );

export const apiMappingSchema = z.object({
  /** Dotted path to the job array; "" means the root is the array. */
  listPath: fieldPath.default(""),
  idField: fieldPath.optional(),
  urlField: fieldPath.optional(),
  /** Used with `{id}` when the payload has no URL field. */
  urlTemplate: z.string().trim().max(2000).optional(),
  titleField: fieldPath,
  locationField: fieldPath.optional(),
  descriptionField: fieldPath.optional(),
  /** Used when the payload has no description; `{url}` is the posting URL. */
  descriptionTemplate: z.string().trim().max(2000).optional(),
  /** Leading non-job rows to drop; only page 1 has them. */
  skipFirst: z.number().int().min(0).max(1000).optional(),
  pageParam: z.string().trim().min(1).max(100).optional(),
  /** Page cap; defaults to the crawl cap when `pageParam` is set. */
  maxPages: z.number().int().min(1).max(CRAWL_MAX_PAGES).optional(),
});

export type IApiMapping = z.infer<typeof apiMappingSchema>;

export interface IMappingProblem {
  field: string;
  reason: string;
}

export interface IMappingResult {
  items: TListingItem[];
  problems: IMappingProblem[];
  /** The list path did not point at an array: the page could not be read. */
  unreadable: boolean;
}

export interface IApiPreview {
  mapping: IApiMapping;
  sampleJobs: TListingItem[];
  problems: IMappingProblem[];
}

const MAX_PROBLEMS = 5;
const logger = new Logger("CrawlJson");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asString = (value: unknown): string | undefined => {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
};

export const getPath = (value: unknown, path: string): unknown => {
  if (!path) return value;

  let current: unknown = value;
  for (const segment of path.split(".")) {
    if (FORBIDDEN_SEGMENTS.has(segment)) return undefined;
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index)) return undefined;
      current = current[index];
      continue;
    }
    if (!isRecord(current)) return undefined;
    current = current[segment];
  }
  return current;
};

export const parseJsonPayload = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    throw new CrawlFetchError("API response is not valid JSON", {
      kind: "fetch_failed",
    });
  }
};

/** A relative row URL is resolved against the company's own site. */
const resolveRowUrl = (raw: string, baseUrl?: string): string | undefined => {
  const absolute = normalizeJobUrl(raw);
  if (absolute) return absolute;
  // Only a path is relative to the site; a free-text value is not a URL.
  if (!baseUrl || !/^\.{0,2}\//u.test(raw)) return undefined;
  try {
    return normalizeJobUrl(new URL(raw, baseUrl).toString());
  } catch {
    return undefined;
  }
};

/** `{id}` is the mapped id; any other `{a.b}` is a field path on the row. */
const fillTemplate = (
  template: string,
  row: unknown,
  id: string | undefined,
): string | undefined => {
  let missing = false;
  const filled = template.replace(/\{([^{}]+)\}/gu, (_match, path: string) => {
    const value = path === "id" ? id : asString(getPath(row, path));
    if (!value) missing = true;
    // A payload value with spaces, `/` or `?` must stay one path/query value.
    return value ? encodeURIComponent(value) : "";
  });
  // A template with nothing filled in gives every row the same URL, which the
  // dedupe would collapse into one job and every other job would miss.
  if (missing || filled === template) return undefined;
  return filled;
};

/**
 * Maps an API payload to listings. Bad rows are reported and skipped; only an
 * unreadable list is a hard failure, so one malformed row cannot lose a crawl.
 */
export const applyMapping = (
  payload: unknown,
  mapping: IApiMapping,
  baseUrl?: string,
): IMappingResult => {
  const problems: IMappingProblem[] = [];
  const addProblem = (field: string, reason: string): void => {
    if (problems.length < MAX_PROBLEMS) problems.push({ field, reason });
  };

  const list = getPath(payload, mapping.listPath);
  if (!Array.isArray(list)) {
    return {
      items: [],
      problems: [
        {
          field: mapping.listPath || "(root)",
          reason: "Expected an array of jobs",
        },
      ],
      unreadable: true,
    };
  }

  const items: TListingItem[] = [];
  const seenUrls = new Set<string>();
  const seenIds = new Set<string>();
  // Row numbers in problems refer to the source array, not the slice.
  const skipped = mapping.skipFirst ?? 0;

  for (const [index, row] of list.slice(skipped).entries()) {
    const rowNumber = index + skipped;
    const title = asString(getPath(row, mapping.titleField));
    if (!title) {
      addProblem(mapping.titleField, `Row ${rowNumber}: missing title`);
      continue;
    }

    const id = mapping.idField
      ? asString(getPath(row, mapping.idField))
      : undefined;
    const rawUrl =
      (mapping.urlField
        ? asString(getPath(row, mapping.urlField))
        : undefined) ??
      (mapping.urlTemplate
        ? fillTemplate(mapping.urlTemplate, row, id)
        : undefined);
    const url = rawUrl ? resolveRowUrl(rawUrl, baseUrl) : undefined;
    if (!url?.startsWith("https://")) {
      addProblem(
        mapping.urlField ?? mapping.urlTemplate ?? "url",
        `Row ${rowNumber}: missing or invalid https URL`,
      );
      continue;
    }

    const externalId =
      id ??
      createHash("sha256")
        .update(url)
        .digest("hex")
        .slice(0, MAX_EXTERNAL_ID_LENGTH);
    if (seenUrls.has(url) || seenIds.has(externalId)) continue;
    seenUrls.add(url);
    seenIds.add(externalId);

    const description =
      (mapping.descriptionField
        ? asString(getPath(row, mapping.descriptionField))
        : undefined) ?? mapping.descriptionTemplate?.replaceAll("{url}", url);
    const location = mapping.locationField
      ? asString(getPath(row, mapping.locationField))
      : undefined;

    items.push({
      externalId: externalId.slice(0, MAX_EXTERNAL_ID_LENGTH),
      url,
      title: title.slice(0, MAX_TITLE_LENGTH),
      location: location?.slice(0, MAX_LOCATION_LENGTH) ?? null,
      description: description
        ? htmlToTextOfEscaped(description).slice(0, MAX_DESCRIPTION_LENGTH) ||
          null
        : null,
    });
  }

  return { items, problems, unreadable: false };
};

const pageUrl = (apiUrl: string, pageParam?: string, page = 1): string => {
  if (!pageParam || page === 1) return apiUrl;
  const url = new URL(apiUrl);
  url.searchParams.set(pageParam, String(page));
  return url.toString();
};

/**
 * Fetches and maps a company's JSON API source. Every hop still goes through
 * `safeFetch`, so the admin-supplied URL cannot reach a private address.
 *
 * `complete` is false whenever rows may exist that this call did not return:
 * a later page failed, or the page cap was reached. A partial listing must
 * never be diffed as if the missing rows were removed from the board.
 */
export const fetchJsonListing = async (company: {
  apiUrl: string | null;
  apiMapping: unknown;
  careerPageUrl?: string | null;
}): Promise<{ items: TListingItem[]; complete: boolean }> => {
  if (!company.apiUrl) {
    throw new CrawlFetchError("Company has no API URL");
  }
  const parsed = apiMappingSchema.safeParse(company.apiMapping);
  if (!parsed.success) {
    throw new CrawlFetchError("Company has an invalid API mapping");
  }
  const mapping = parsed.data;
  // Pagination without an explicit cap means "until the source runs out": a
  // one-page default would fetch page 1 only and still call the listing partial.
  const maxPages = mapping.pageParam
    ? Math.min(mapping.maxPages ?? CRAWL_MAX_PAGES, CRAWL_MAX_PAGES)
    : 1;
  const baseUrl = company.careerPageUrl ?? company.apiUrl;

  const items: TListingItem[] = [];
  const seenUrls = new Set<string>();
  const seenIds = new Set<string>();
  let complete = true;

  for (let page = 1; page <= maxPages; page++) {
    const before = items.length;
    let text: string;
    try {
      ({ text } = await safeFetch(
        pageUrl(company.apiUrl, mapping.pageParam, page),
        {
          maxBytes: ATS_MAX_BODY_BYTES,
          deadlineMs: ATS_FETCH_DEADLINE_MS,
        },
      ));
    } catch (error) {
      if (page === 1) throw error;
      // Some APIs answer 404 past the last page: that is the end of the data,
      // not a partial view of it.
      if (error instanceof CrawlFetchError && error.status === 404) break;
      // Page 1 was fine: keep what it gave us, but never diff it as complete.
      logger.warn("JSON source page failed, keeping the earlier pages", {
        page,
        message: error instanceof Error ? error.message : String(error),
      });
      complete = false;
      break;
    }
    let payload: unknown;
    try {
      payload = parseJsonPayload(text);
    } catch (error) {
      if (page === 1) throw error;
      // A failed fetch on page 2 keeps page 1; bad JSON must do the same.
      logger.warn("JSON source page is unreadable, keeping the earlier pages", {
        page,
        message: error instanceof Error ? error.message : String(error),
      });
      complete = false;
      break;
    }
    const result = applyMapping(
      payload,
      // `skipFirst` drops a leading non-job row, which only page 1 has.
      page === 1 ? mapping : { ...mapping, skipFirst: 0 },
      baseUrl,
    );
    if (result.unreadable) {
      if (page === 1) {
        throw new CrawlFetchError(`API source page ${page} has no job array`, {
          kind: "fetch_failed",
        });
      }
      complete = false;
      break;
    }
    if (result.problems.length > 0) {
      logger.warn("JSON source skipped rows", {
        page,
        problems: result.problems,
      });
      // A skipped row may be a live job, so this is a partial view: counting
      // its stored job as a miss would close a posting that still exists.
      complete = false;
    }

    for (const item of result.items) {
      if (seenUrls.has(item.url)) continue;
      if (item.externalId && seenIds.has(item.externalId)) continue;
      seenUrls.add(item.url);
      if (item.externalId) seenIds.add(item.externalId);
      items.push(item);
    }

    // No new rows: an empty page is the end of the data, but a page that
    // repeats earlier rows means the source ignored `pageParam` and the rest
    // of the board was never read. Only the first proves the whole board.
    if (page > 1 && items.length === before) {
      if (result.items.length > 0) complete = false;
      break;
    }
    // The board may still have rows past the configured cap.
    if (mapping.pageParam && page === maxPages) complete = false;
  }

  if (items.length === 0) {
    throw new CrawlFetchError("API source returned no job listings", {
      kind: "no_candidates",
    });
  }

  return { items, complete };
};

const truncateSample = (value: unknown, depth: number): unknown => {
  if (depth > 6) return "[...]";
  if (typeof value === "string") {
    return value.length > MAPPING_SAMPLE_STRING_LENGTH
      ? `${value.slice(0, MAPPING_SAMPLE_STRING_LENGTH)}…`
      : value;
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, MAPPING_SAMPLE_ITEMS)
      .map((entry) => truncateSample(entry, depth + 1));
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        truncateSample(entry, depth + 1),
      ]),
    );
  }
  return value;
};

/**
 * The AI gets the surrounding keys too: `listPath` is relative to the sample
 * root, so returning the bare job array would make it propose `""` and the
 * mapping would then be applied to the wrapped payload and fail.
 */
export const trimApiSample = (payload: unknown): unknown =>
  truncateSample(payload, 0);
