import { parseDocument } from "htmlparser2";

import { normalizeJobUrl } from "@/src/common/url";

import {
  MAX_DESCRIPTION_LENGTH,
  MAX_DOM_DEPTH,
  MAX_JSON_BLOCK_LENGTH,
  MAX_LOCATION_LENGTH,
  MAX_TITLE_LENGTH,
  MAX_URL_LENGTH,
  SPA_MAX_SHELL_TEXT,
} from "./crawl.constants";
import type { TListingItem } from "./crawl.constants";

const NOISE_TAGS = new Set([
  "head",
  "script",
  "style",
  "noscript",
  "iframe",
  "object",
  "embed",
  // Not `form`: old ASP.NET pages wrap the whole body in one, which would
  // otherwise strip every posting to empty text.
  "select",
  "option",
  "button",
  "textarea",
  "svg",
  "template",
]);
const BLOCK_TAGS = new Set([
  "p",
  "div",
  "br",
  "li",
  "tr",
  // A table cell is a block of its own: without this, "Location" and "Dhaka"
  // glue into one word.
  "td",
  "th",
  "dt",
  "dd",
  "pre",
  "blockquote",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "section",
  "article",
  "header",
  "footer",
  "table",
  "ul",
  "ol",
]);
/**
 * A keyword followed by a segment. Bare `/careers` and `/apply` are nav links,
 * not postings; treating them as jobs stored the listing page as a description.
 */
const JOB_PATH_REGEX =
  /(?:^|\/)(?:jobs?|careers?|positions?|openings?|vacanc(?:y|ies))\/[^/]+/i;
/**
 * Embedded boards keep every posting on the listing path and carry the id in
 * the query (`company.com/careers?gh_jid=123`), so the path alone is not enough.
 */
const JOB_QUERY_REGEX = /[?&](?:gh_jid|job[_-]?id|jobid|posting[_-]?id)=/iu;
/** Tags that only appear when a board shipped escaped HTML. */
const MARKUP_HINT =
  /<(?:a|p|br|div|ul|ol|li|h[1-6]|strong|em|span|table|thead|tbody|tr|td|section|article|header|footer)\b[^>]*>/iu;

/** Structural view of htmlparser2's DOM; keeps the walker free of domhandler types. */
interface INode {
  type: string;
  name?: string;
  data?: string;
  attribs?: Record<string, string>;
  children?: INode[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const firstString = (...values: unknown[]): string | undefined => {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
};

const normalizeWhitespace = (value: string): string =>
  value
    .replace(/\r\n?/gu, "\n")
    .replace(/\u0000/gu, "")
    .replace(/[^\S\n]+/gu, " ")
    .replace(/ *\n */gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();

/** True when both values normalize to the same page, query included. */
const samePage = (value: string, baseUrl: string): boolean => {
  const left = normalizeJobUrl(value);
  return left !== undefined && left === normalizeJobUrl(baseUrl);
};

/** `www.` and the apex are the same site for link eligibility. */
export const siteHost = (host: string): string =>
  host
    .trim()
    .toLowerCase()
    .replace(/^www\./u, "");

const sameHost = (value: string, baseUrl: string): boolean => {
  try {
    return (
      siteHost(new URL(value).hostname) === siteHost(new URL(baseUrl).hostname)
    );
  } catch {
    return false;
  }
};

export const hostMatches = (host: string, allowed?: string | null): boolean => {
  if (!allowed) return false;
  const base = siteHost(allowed.trim().replace(/^\*?\./u, ""));
  const candidate = siteHost(host);
  return base !== "" && (candidate === base || candidate.endsWith(`.${base}`));
};

/** Cross-host links often read "Apply"; their path carries the real title. */
const GENERIC_ANCHOR_TITLE =
  /^(?:apply(?: now| here)?|view(?: job| details)?|details|read more|learn more|more)$/iu;

const titleFromUrl = (url: string): string => {
  let segment = "";
  try {
    segment = new URL(url).pathname.split("/").filter(Boolean).pop() ?? "";
  } catch {
    return "";
  }
  // A numeric id ("/jobs/12345") is not a title; let the caller fall back.
  if (!/[a-z]/iu.test(segment)) return "";
  return segment
    .replace(/[-_]+/gu, " ")
    .replace(/(^|\s)\S/gu, (match) => match.toUpperCase())
    .trim();
};

const APP_ROOT_IDS = new Set(["root", "app", "__next", "__nuxt"]);

/**
 * The app root may hold a spinner instead of being empty, so the marker is
 * matched by exact id (or `app-root`) and checked for text, not by markup.
 */
const hasEmptyAppRoot = (html: string): boolean =>
  findFirst(parse(html).children ?? [], (node) => {
    if (node.type !== "tag") return false;
    const name = node.name?.toLowerCase() ?? "";
    const isRoot =
      name === "app-root" ||
      (name !== "" && APP_ROOT_IDS.has((node.attribs?.id ?? "").toLowerCase()));
    return isRoot && textOf(node.children ?? []).trim() === "";
  }) !== null;

/** Tested on raw HTML: `htmlToText` drops `noscript` like every other noise tag. */
const SPA_NOSCRIPT =
  /<noscript\b[^>]*>[^<]*(?:enable|requires?)\s+javascript/iu;

/**
 * Tiny visible text plus an empty app root or an "enable JavaScript" notice.
 * Detection runs only after a zero-result scrape, so healthy pages cost nothing.
 */
export const looksLikeSpaShell = (html: string): boolean =>
  htmlToText(html).length < SPA_MAX_SHELL_TEXT &&
  (hasEmptyAppRoot(html) || SPA_NOSCRIPT.test(html));

const parse = (html: string): INode => parseDocument(html);

const textOf = (nodes: INode[]): string => {
  const out: string[] = [];

  const visit = (node: INode, depth: number): void => {
    if (depth > MAX_DOM_DEPTH) return;

    if (node.type === "text") {
      out.push(node.data ?? "");
      return;
    }
    if (node.type !== "tag" && node.type !== "root") return;

    const name = node.name?.toLowerCase() ?? "";
    if (name && NOISE_TAGS.has(name)) return;

    const block = BLOCK_TAGS.has(name);
    if (block) out.push("\n");
    for (const child of node.children ?? []) visit(child, depth + 1);
    if (block) out.push("\n");
  };

  for (const node of nodes) visit(node, 0);
  return out.join("");
};

const findFirst = (
  nodes: INode[],
  predicate: (node: INode) => boolean,
  depth = 0,
): INode | null => {
  if (depth > MAX_DOM_DEPTH) return null;

  for (const node of nodes) {
    if (predicate(node)) return node;
    const found = findFirst(node.children ?? [], predicate, depth + 1);
    if (found) return found;
  }
  return null;
};

const findAll = (
  nodes: INode[],
  predicate: (node: INode) => boolean,
  out: INode[],
  depth = 0,
): void => {
  if (depth > MAX_DOM_DEPTH) return;

  for (const node of nodes) {
    if (predicate(node)) out.push(node);
    findAll(node.children ?? [], predicate, out, depth + 1);
  }
};

/**
 * Strips the page down to text. Parsing decodes entities exactly once, so
 * `List&lt;String&gt;` stays `List<String>` instead of vanishing as a tag.
 *
 * The limit is the caller's: a description caps at `MAX_DESCRIPTION_LENGTH`,
 * but a page read for the AI needs the AI's own cap, and a caller that reads
 * the length back must know whether the text was cut.
 */
export const htmlToText = (
  html: string,
  limit: number = MAX_DESCRIPTION_LENGTH,
): string =>
  normalizeWhitespace(textOf(parse(html).children ?? [])).slice(0, limit);

/**
 * Greenhouse (and some JSON-LD feeds) ship HTML-escaped HTML, which parses to
 * literal tag text. A second pass only runs when known tags survived the first.
 */
export const htmlToTextOfEscaped = (value: string): string => {
  const once = htmlToText(value);
  return MARKUP_HINT.test(once) ? htmlToText(once) : once;
};

/** The posting body only, for pages where the whole page is mostly chrome. */
export const extractMainText = (html: string): string | null => {
  const nodes = parse(html).children ?? [];
  const main = findFirst(nodes, (node) => node.name === "main");
  // An empty <main> must fall through: the posting can sit in an <article>
  // below it.
  const mainText = main ? normalizeWhitespace(textOf(main.children ?? [])) : "";
  if (mainText) return mainText;

  // Without a <main>, a page can hold several <article> cards (related jobs,
  // say); the first is often a small one, so the longest is the posting body.
  const articles: INode[] = [];
  findAll(nodes, (node) => node.name === "article", articles);
  let body = "";
  for (const article of articles) {
    const text = normalizeWhitespace(textOf(article.children ?? []));
    if (text.length > body.length) body = text;
  }
  return body || null;
};

const isJobPosting = (record: Record<string, unknown>): boolean => {
  const type = record["@type"];
  const types = Array.isArray(type) ? type : [type];
  return types.some(
    (entry) =>
      typeof entry === "string" && entry.toLowerCase() === "jobposting",
  );
};

const collectJobPostings = (
  value: unknown,
  depth: number,
  out: Record<string, unknown>[],
): void => {
  if (depth > MAX_DOM_DEPTH) return;

  if (Array.isArray(value)) {
    for (const entry of value) collectJobPostings(entry, depth + 1, out);
    return;
  }
  if (!isRecord(value)) return;

  if (isJobPosting(value)) out.push(value);
  for (const [key, child] of Object.entries(value)) {
    if (key === "description") continue;
    collectJobPostings(child, depth + 1, out);
  }
};

export const extractJobPostings = (html: string): Record<string, unknown>[] => {
  const postings: Record<string, unknown>[] = [];

  const scripts: INode[] = [];
  const visit = (node: INode, depth: number): void => {
    if (depth > MAX_DOM_DEPTH) return;
    if (node.name === "script") {
      const type = node.attribs?.type;
      if (type?.trim().toLowerCase() === "application/ld+json") {
        scripts.push(node);
      }
      return;
    }
    for (const child of node.children ?? []) visit(child, depth + 1);
  };
  for (const node of parse(html).children ?? []) visit(node, 0);

  for (const script of scripts) {
    const raw = (script.children ?? [])
      .map((child) => (child.type === "text" ? (child.data ?? "") : ""))
      .join("")
      .trim();
    if (!raw || raw.length > MAX_JSON_BLOCK_LENGTH) continue;

    try {
      collectJobPostings(JSON.parse(raw), 0, postings);
    } catch {
      // A broken block must not fail the page; the anchors are still usable.
    }
  }

  return postings;
};

const locationText = (value: unknown): string | null =>
  typeof value === "string" && value.trim()
    ? value.trim().slice(0, MAX_LOCATION_LENGTH)
    : null;

const addressOf = (address: unknown): string | null => {
  const direct = locationText(address);
  if (direct) return direct;
  if (!isRecord(address)) return null;

  const parts = [
    address.addressLocality,
    address.addressRegion,
    address.addressCountry,
  ].filter((part): part is string => typeof part === "string" && Boolean(part));
  return parts.length > 0
    ? parts.join(", ").slice(0, MAX_LOCATION_LENGTH)
    : null;
};

const locationOf = (posting: Record<string, unknown>): string | null => {
  const raw = posting.jobLocation;
  const entries = Array.isArray(raw) ? raw : [raw];

  for (const entry of entries) {
    const direct = locationText(entry);
    if (direct) return direct;
    if (!isRecord(entry)) continue;
    const address = addressOf(entry.address);
    if (address) return address;
    const name = firstString(entry.name);
    if (name) return name.slice(0, MAX_LOCATION_LENGTH);
  }

  return null;
};

const externalIdOf = (posting: Record<string, unknown>): string | null => {
  const identifier = posting.identifier;
  if (typeof identifier === "string") return identifier.trim() || null;
  if (isRecord(identifier)) {
    return firstString(identifier.value, identifier.name) ?? null;
  }
  return null;
};

const urlOf = (posting: Record<string, unknown>): string | undefined => {
  const raw = posting.url;
  if (isRecord(raw)) return firstString(raw["@id"], raw.url);
  return firstString(raw);
};

const postingToItem = (
  posting: Record<string, unknown>,
  baseUrl: string,
  allowedHost?: string | null,
): TListingItem | null => {
  const url = urlOf(posting);
  const normalized = url ? normalizeJobUrl(url) : undefined;
  if (!normalized || normalized.length > MAX_URL_LENGTH) return null;
  // JSON-LD is page data, not a trusted link: a compromised page must not be
  // able to inject arbitrary URLs shown to users as job links. The company's
  // own allowlisted host is the only cross-origin exception.
  if (!sameHost(normalized, baseUrl)) {
    let host: string;
    try {
      host = new URL(normalized).hostname.toLowerCase();
    } catch {
      return null;
    }
    if (!hostMatches(host, allowedHost)) return null;
  }

  const title = firstString(posting.title, posting.name, posting.headline);
  const description =
    typeof posting.description === "string"
      ? htmlToTextOfEscaped(posting.description) || null
      : null;

  return {
    externalId: externalIdOf(posting),
    url: normalized,
    title: (title ?? normalized).slice(0, MAX_TITLE_LENGTH),
    location: locationOf(posting),
    description,
  };
};

/** JSON-LD JobPosting descriptions are already the full posting body. */
export const extractJobPostingDescription = (html: string): string | null => {
  for (const posting of extractJobPostings(html)) {
    if (typeof posting.description === "string") {
      const text = htmlToTextOfEscaped(posting.description);
      if (text) return text;
    }
  }
  return null;
};

export interface TAnchor {
  url: string;
  title: string;
}

/**
 * `anyPath` is the AI fallback's candidate set: every same-host link with its
 * anchor text, since a board without job-shaped paths still has titles to map.
 */
export const extractAnchors = (
  html: string,
  baseUrl: string,
  anyPath = false,
  allowedHost?: string | null,
): TAnchor[] => {
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    return [];
  }

  const anchors: TAnchor[] = [];
  // A job card often links the same URL twice: a bare "Apply" button first,
  // the real title second, so a duplicate is kept for its better title.
  const seen = new Map<string, { anchor: TAnchor; generic: boolean }>();

  const eligibleUrl = (href: string): URL | null => {
    let resolved: URL;
    try {
      resolved = new URL(href, base);
    } catch {
      return null;
    }
    if (resolved.protocol !== "https:" && resolved.protocol !== "http:") {
      return null;
    }
    const host = resolved.hostname.toLowerCase();
    const baseHost = base.hostname.toLowerCase();
    // Same host is always eligible. A cross-origin host is eligible only when
    // the admin allowlisted it for this company, in deterministic and AI mode
    // alike; without that value a career page cannot inject foreign job links.
    if (
      siteHost(host) !== siteHost(baseHost) &&
      !hostMatches(host, allowedHost)
    ) {
      return null;
    }
    // The listing page links to itself in the nav; it is never a posting.
    if (samePage(resolved.toString(), base.toString())) return null;
    if (
      !anyPath &&
      !JOB_PATH_REGEX.test(resolved.pathname) &&
      !JOB_QUERY_REGEX.test(resolved.search)
    ) {
      return null;
    }
    return resolved;
  };

  const add = (href: string, node: INode): void => {
    const resolved = eligibleUrl(href);
    if (!resolved) return;

    const url = normalizeJobUrl(resolved.toString());
    if (!url || url.length > MAX_URL_LENGTH) return;

    const text = normalizeWhitespace(textOf(node.children ?? [])).slice(
      0,
      MAX_TITLE_LENGTH,
    );
    const generic = !text || GENERIC_ANCHOR_TITLE.test(text);

    const known = seen.get(url);
    if (known) {
      if (known.generic && !generic) {
        known.anchor.title = text;
        known.generic = false;
      }
      return;
    }

    // A query-addressed posting (`/careers?gh_jid=1`) has a listing path, not a
    // slug: its last segment would name every job "Careers". Fall back to the
    // URL instead, which carries the id.
    let title = text;
    if (generic) {
      title = JOB_QUERY_REGEX.test(resolved.search) ? "" : titleFromUrl(url);
    }
    const anchor = { url, title: title || url };
    seen.set(url, { anchor, generic });
    anchors.push(anchor);
  };

  const visit = (node: INode, depth: number): void => {
    if (depth > MAX_DOM_DEPTH) return;
    if (node.name === "a") {
      const href = node.attribs?.href;
      if (href && !href.startsWith("#") && !href.startsWith("mailto:")) {
        add(href, node);
      }
    }
    for (const child of node.children ?? []) visit(child, depth + 1);
  };

  for (const node of parse(html).children ?? []) visit(node, 0);
  return anchors;
};

/**
 * Deterministic scrape: JSON-LD postings first, then job-shaped anchors on the
 * same host.
 */
export const scrapeListing = (
  html: string,
  baseUrl: string,
  allowedHost?: string | null,
): TListingItem[] => {
  const items: TListingItem[] = [];
  const seen = new Set<string>();

  const add = (item: TListingItem) => {
    if (seen.has(item.url)) return;
    seen.add(item.url);
    items.push(item);
  };

  for (const posting of extractJobPostings(html)) {
    const item = postingToItem(posting, baseUrl, allowedHost);
    if (item) add(item);
  }

  for (const anchor of extractAnchors(html, baseUrl, false, allowedHost)) {
    add({
      externalId: null,
      url: anchor.url,
      title: anchor.title,
      location: null,
      description: null,
    });
  }

  return items;
};
