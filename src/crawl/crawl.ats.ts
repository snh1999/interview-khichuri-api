import { normalizeJobUrl } from "@/src/common/url";
import type { TCompany } from "@/src/database/database.types";

import {
  ATS_FETCH_DEADLINE_MS,
  ATS_MAX_BODY_BYTES,
  CRAWL_MAX_PAGES,
  MAX_DESCRIPTION_LENGTH,
  MAX_EXTERNAL_ID_LENGTH,
  MAX_LOCATION_LENGTH,
  MAX_TITLE_LENGTH,
  MAX_URL_LENGTH,
} from "./crawl.constants";
import type { TListingItem } from "./crawl.constants";
import { CrawlFetchError, safeFetch } from "./crawl.safe-fetch";
import { htmlToTextOfEscaped } from "./crawl.scrape";

/** Fixed hosts per provider: the board id is a slug, never a URL. */
export const ATS_BOARD_ID_REGEX = /^[a-zA-Z0-9_-]+$/;

type TAtsProvider = "greenhouse" | "lever" | "ashby";
type TFetchPage = (url: string) => Promise<{ text: string }>;

interface IParsedPage {
  items: TListingItem[];
  hasMore: boolean;
  /** Rows dropped as unusable: the board is then a partial view of itself. */
  skipped: number;
}

const ATS_ENDPOINTS: Record<TAtsProvider, (boardId: string) => string> = {
  greenhouse: (boardId) =>
    `https://boards-api.greenhouse.io/v1/boards/${boardId}/jobs?content=true`,
  lever: (boardId) => `https://api.lever.co/v0/postings/${boardId}?mode=json`,
  ashby: (boardId) =>
    `https://api.ashbyhq.com/posting-api/job-board/${boardId}`,
};

const isAtsProvider = (provider: unknown): provider is TAtsProvider =>
  provider === "greenhouse" || provider === "lever" || provider === "ashby";

/** The fixed host a provider fetches; the pause key for ATS companies. */
export const atsHost = (
  provider: unknown,
  boardId: string | null,
): string | null => {
  if (!isAtsProvider(provider)) return null;
  if (!boardId || !ATS_BOARD_ID_REGEX.test(boardId)) return null;
  try {
    return new URL(ATS_ENDPOINTS[provider](boardId)).hostname;
  } catch {
    return null;
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asArray = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];

const firstString = (...values: unknown[]): string | undefined => {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
};

/** `null` marks a row that cannot be used: it is skipped, not fatal. */
const toItem = ({
  externalId,
  url,
  title,
  location,
  description,
}: {
  externalId: unknown;
  url: unknown;
  title: unknown;
  location: unknown;
  description?: string | null;
}): TListingItem | null => {
  const rawExternalId =
    typeof externalId === "number"
      ? String(externalId)
      : firstString(externalId);
  if (!rawExternalId) return null;
  if (rawExternalId.length > MAX_EXTERNAL_ID_LENGTH) return null;

  const rawUrl = firstString(url);
  const normalized = rawUrl ? normalizeJobUrl(rawUrl) : undefined;
  if (!normalized || normalized.length > MAX_URL_LENGTH) return null;

  return {
    externalId: rawExternalId,
    url: normalized,
    title: (firstString(title) ?? normalized).slice(0, MAX_TITLE_LENGTH),
    location: firstString(location)?.slice(0, MAX_LOCATION_LENGTH) ?? null,
    description: description?.slice(0, MAX_DESCRIPTION_LENGTH) ?? null,
  };
};

/**
 * One unusable row must not fail the board: it is dropped and counted, and
 * the board is reported as a partial view so no unseen job is closed.
 */
const collect = <T>(
  rows: T[],
  itemOf: (row: T) => TListingItem | null,
): { items: TListingItem[]; skipped: number } => {
  const items: TListingItem[] = [];
  let skipped = 0;
  for (const row of rows) {
    const item = itemOf(row);
    if (item === null) {
      skipped++;
      continue;
    }
    items.push(item);
  }
  return { items, skipped };
};

const parseGreenhouse = (payload: unknown): IParsedPage => {
  if (!isRecord(payload) || !Array.isArray(payload.jobs)) {
    throw new CrawlFetchError("ATS board returned an invalid payload");
  }
  const { items, skipped } = collect(payload.jobs.filter(isRecord), (job) => {
    const location = isRecord(job.location)
      ? firstString(job.location.name)
      : job.location;
    const content = firstString(job.content);

    return toItem({
      externalId: job.id,
      url: job.absolute_url,
      title: job.title,
      location,
      description: content ? htmlToTextOfEscaped(content) : null,
    });
  });

  return { items, hasMore: false, skipped };
};

/**
 * Lever splits a posting into an intro, a list of sections and a closing note;
 * `descriptionPlain` alone is only the intro, so a job stored from it would be
 * silently truncated and marked `ok`.
 */
const leverDescription = (job: Record<string, unknown>): string | null => {
  const parts: string[] = [];
  const introPlain = firstString(job.descriptionPlain);
  const introHtml = firstString(job.description);
  if (introPlain) parts.push(introPlain);
  else if (introHtml) parts.push(htmlToTextOfEscaped(introHtml));

  for (const entry of asArray(job.lists)) {
    if (!isRecord(entry)) continue;
    // `text` is the section heading ("Requirements"); `content` is its body.
    const heading = firstString(entry.text);
    const content = firstString(entry.content);
    if (heading) parts.push(heading);
    if (content) parts.push(htmlToTextOfEscaped(content));
  }

  const additionalPlain = firstString(job.additionalPlain);
  const additionalHtml = firstString(job.additional);
  if (additionalPlain) parts.push(additionalPlain);
  else if (additionalHtml) parts.push(htmlToTextOfEscaped(additionalHtml));

  return parts.join("\n\n") || null;
};

const parseLever = (payload: unknown): IParsedPage => {
  if (!Array.isArray(payload)) {
    throw new CrawlFetchError("ATS board returned an invalid payload");
  }
  const { items, skipped } = collect(payload.filter(isRecord), (job) => {
    const categories = isRecord(job.categories) ? job.categories : {};

    return toItem({
      externalId: job.id,
      url: job.hostedUrl,
      title: job.text,
      location: categories.location,
      description: leverDescription(job),
    });
  });

  return { items, hasMore: false, skipped };
};

const parseAshby = (payload: unknown): IParsedPage => {
  if (!isRecord(payload) || !Array.isArray(payload.jobs)) {
    throw new CrawlFetchError("ATS board returned an invalid payload");
  }
  // `isListed: false` is a hidden posting; discovery must not show it.
  const { items, skipped } = collect(
    payload.jobs.filter(isRecord).filter((job) => job.isListed !== false),
    (job) => {
      const plain = firstString(job.descriptionPlain);
      const html = firstString(job.descriptionHtml);

      return toItem({
        externalId: job.id,
        url: job.jobUrl,
        title: job.title,
        location: job.location,
        description: plain ?? (html ? htmlToTextOfEscaped(html) : null),
      });
    },
  );

  return { items, hasMore: false, skipped };
};

const parsePage = (provider: TAtsProvider, body: string): IParsedPage => {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new CrawlFetchError("ATS board returned invalid JSON");
  }

  switch (provider) {
    case "greenhouse":
      return parseGreenhouse(payload);
    case "lever":
      return parseLever(payload);
    case "ashby":
      return parseAshby(payload);
  }
};

/**
 * One crawl of an ATS board. Greenhouse/Lever/Ashby return the whole board in a
 * single response, so the page loop only ever runs once for them; it stays for
 * providers that paginate. A failed page fails the whole crawl.
 *
 * `complete` is false when a row was dropped: the board is then a partial view
 * of itself, and a job missing from it may still be live.
 */
export const fetchAtsListing = async (
  company: TCompany,
  fetchPage: TFetchPage = (url) =>
    safeFetch(url, {
      maxBytes: ATS_MAX_BODY_BYTES,
      deadlineMs: ATS_FETCH_DEADLINE_MS,
    }),
): Promise<{ items: TListingItem[]; complete: boolean }> => {
  const provider = company.provider;
  if (!isAtsProvider(provider)) {
    throw new CrawlFetchError("Company is not configured for an ATS provider");
  }

  const boardId = company.atsBoardId ?? "";
  if (!ATS_BOARD_ID_REGEX.test(boardId)) {
    throw new CrawlFetchError("Company has no valid ATS board id");
  }

  const items: TListingItem[] = [];
  let skipped = 0;

  for (let page = 0; page < CRAWL_MAX_PAGES; page++) {
    const response = await fetchPage(ATS_ENDPOINTS[provider](boardId));
    const parsed = parsePage(provider, response.text);
    items.push(...parsed.items);
    skipped += parsed.skipped;
    if (!parsed.hasMore) {
      // A board whose rows were all dropped cannot be read: the crawl fails
      // instead of diffing an empty listing that would close every job. A
      // board that parsed cleanly and has no rows is empty (the company
      // removed its last posting), and the close checks must see that.
      if (items.length === 0 && skipped > 0) {
        throw new CrawlFetchError("ATS board returned no jobs");
      }
      return { items, complete: skipped === 0 };
    }
  }

  throw new CrawlFetchError("ATS board exceeds the page cap");
};
