import { createHash } from "node:crypto";

import { Logger } from "@nestjs/common";
import { z } from "zod";

import { normalizeJobUrl } from "@/src/common/url";

import {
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
  companyField: fieldPath.optional(),
  skipFirst: z.number().int().min(0).max(1000).optional(),
  pageParam: z.string().trim().min(1).max(100).optional(),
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

/**
 * Maps an API payload to listings. Bad rows are reported and skipped; only an
 * unreadable list is a hard failure, so one malformed row cannot lose a crawl.
 */
export const applyMapping = (
  payload: unknown,
  mapping: IApiMapping,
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
    };
  }

  const items: TListingItem[] = [];
  const seenUrls = new Set<string>();
  const seenIds = new Set<string>();

  for (const [index, row] of list.slice(mapping.skipFirst ?? 0).entries()) {
    const title = asString(getPath(row, mapping.titleField));
    if (!title) {
      addProblem(mapping.titleField, `Row ${index}: missing title`);
      continue;
    }

    const id = mapping.idField
      ? asString(getPath(row, mapping.idField))
      : undefined;
    const rawUrl =
      (mapping.urlField
        ? asString(getPath(row, mapping.urlField))
        : undefined) ??
      (mapping.urlTemplate && id
        ? mapping.urlTemplate.replaceAll("{id}", id)
        : undefined);
    const url = rawUrl ? normalizeJobUrl(rawUrl) : undefined;
    if (!url?.startsWith("https://")) {
      addProblem(
        mapping.urlField ?? mapping.urlTemplate ?? "url",
        `Row ${index}: missing or invalid https URL`,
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

    const description = mapping.descriptionField
      ? asString(getPath(row, mapping.descriptionField))
      : undefined;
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

  return { items, problems };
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
 */
export const fetchJsonListing = async (company: {
  apiUrl: string | null;
  apiMapping: unknown;
}): Promise<TListingItem[]> => {
  if (!company.apiUrl) {
    throw new CrawlFetchError("Company has no API URL");
  }
  const parsed = apiMappingSchema.safeParse(company.apiMapping);
  if (!parsed.success) {
    throw new CrawlFetchError("Company has an invalid API mapping");
  }
  const mapping = parsed.data;
  const maxPages = mapping.pageParam
    ? Math.min(mapping.maxPages ?? 1, CRAWL_MAX_PAGES)
    : 1;

  const items: TListingItem[] = [];
  const seenUrls = new Set<string>();
  const seenIds = new Set<string>();

  for (let page = 1; page <= maxPages; page++) {
    const before = items.length;
    const { text } = await safeFetch(
      pageUrl(company.apiUrl, mapping.pageParam, page),
      { maxBytes: ATS_MAX_BODY_BYTES },
    );
    const result = applyMapping(parseJsonPayload(text), mapping);
    if (result.problems.length > 0) {
      logger.warn("JSON source skipped rows", {
        page,
        problems: result.problems,
      });
    }

    for (const item of result.items) {
      if (seenUrls.has(item.url)) continue;
      if (item.externalId && seenIds.has(item.externalId)) continue;
      seenUrls.add(item.url);
      if (item.externalId) seenIds.add(item.externalId);
      items.push(item);
    }

    // No new rows means the source ignored `pageParam` (or ran out of pages):
    // keep paginating and the same first page is fetched up to `maxPages` times.
    if (page > 1 && items.length === before) break;
  }

  if (items.length === 0) {
    throw new CrawlFetchError("API source returned no job listings", {
      kind: "no_candidates",
    });
  }

  return items;
};

const findFirstObjectArray = (
  value: unknown,
  depth: number,
): unknown[] | null => {
  if (depth > 4) return null;
  if (Array.isArray(value)) {
    return value.some(isRecord) ? value : null;
  }
  if (!isRecord(value)) return null;

  for (const child of Object.values(value)) {
    const found = findFirstObjectArray(child, depth + 1);
    if (found) return found;
  }
  return null;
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
 * The AI gets the first job rows only: enough to see the field names, small
 * enough that descriptions cannot eat the prompt budget.
 */
export const trimApiSample = (payload: unknown): unknown =>
  truncateSample(findFirstObjectArray(payload, 0) ?? payload, 0);
