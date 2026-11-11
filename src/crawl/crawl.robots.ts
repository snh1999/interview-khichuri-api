import { Injectable, Logger } from "@nestjs/common";

import { CRAWL_USER_AGENT, ROBOTS_CACHE_MS } from "./crawl.constants";
import { CrawlFetchError, safeFetch } from "./crawl.safe-fetch";

interface IRobotsRule {
  allow: boolean;
  pattern: string;
  /** Longest pattern wins; `Allow` wins ties. */
  length: number;
}

interface IRobotsEntry {
  rules: IRobotsRule[];
  crawlDelayMs: number;
}

interface IRobotsGroup {
  agents: string[];
  rules: { key: string; value: string }[];
}

const EMPTY_ENTRY: IRobotsEntry = { rules: [], crawlDelayMs: 0 };

/** The robots product token comes from the request UA, never a second copy. */
const PRODUCT_TOKEN = CRAWL_USER_AGENT.split("/")[0].trim().toLowerCase();

/**
 * Linear wildcard matcher. A robots.txt comes from an untrusted host, and one
 * regex per rule with several `.*` backtracks catastrophically on a long path,
 * so `*` is matched by walking the pattern segments instead.
 */
const matchesRule = (pattern: string, path: string): boolean => {
  const anchored = pattern.endsWith("$");
  const parts = (anchored ? pattern.slice(0, -1) : pattern).split("*");
  const first = parts[0] ?? "";
  if (!path.startsWith(first)) return false;
  if (parts.length === 1) return anchored ? path === first : true;

  const last = parts.at(-1) ?? "";
  let position = first.length;
  for (const part of parts.slice(1, -1)) {
    const at = path.indexOf(part, position);
    if (at === -1) return false;
    position = at + part.length;
  }
  return anchored
    ? path.length - last.length >= position && path.endsWith(last)
    : path.includes(last, position);
};

const parseRobots = (text: string): IRobotsEntry => {
  const groups: IRobotsGroup[] = [];
  let group: IRobotsGroup | null = null;
  let groupHasRules = false;

  for (const rawLine of text.split(/\r?\n/gu)) {
    const line = rawLine.replace(/#.*$/u, "").trim();
    if (!line) continue;

    const separator = line.indexOf(":");
    if (separator < 0) continue;
    const key = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();

    if (key === "user-agent") {
      if (!group || groupHasRules) {
        group = { agents: [], rules: [] };
        groups.push(group);
        groupHasRules = false;
      }
      if (value) group.agents.push(value.toLowerCase());
      continue;
    }

    if (group) {
      group.rules.push({ key, value });
      groupHasRules = true;
    }
  }

  const matchesToken = (agent: string): boolean =>
    agent !== "*" &&
    (PRODUCT_TOKEN.startsWith(agent) || agent.startsWith(PRODUCT_TOKEN));

  // RFC 9309 §2.2.1: merge every matching group; use `*` only when none match.
  let selected = groups.filter((entry) => entry.agents.some(matchesToken));
  if (selected.length === 0) {
    selected = groups.filter((entry) => entry.agents.includes("*"));
  }

  const rules: IRobotsRule[] = [];
  let crawlDelayMs = 0;

  for (const entry of selected) {
    for (const rule of entry.rules) {
      if (rule.key === "crawl-delay") {
        const seconds = Number(rule.value);
        if (Number.isFinite(seconds) && seconds > 0) {
          crawlDelayMs = Math.max(crawlDelayMs, seconds * 1000);
        }
        continue;
      }
      if ((rule.key !== "allow" && rule.key !== "disallow") || !rule.value) {
        continue;
      }
      rules.push({
        allow: rule.key === "allow",
        // A rule value is a path pattern: match it as written, linearly.
        pattern: rule.value,
        length: rule.value.length,
      });
    }
  }

  return { rules, crawlDelayMs };
};

const allows = (entry: IRobotsEntry, path: string): boolean => {
  let best: IRobotsRule | null = null;
  for (const rule of entry.rules) {
    if (!matchesRule(rule.pattern, path)) continue;
    if (
      best === null ||
      rule.length > best.length ||
      (rule.length === best.length && rule.allow && !best.allow)
    ) {
      best = rule;
    }
  }
  return best === null ? true : best.allow;
};

/**
 * robots.txt for scrape targets only: ATS and job-board endpoints are contract
 * APIs, so they never get a robots check. Failures are cached for 24h and must
 * not silently block a whole company.
 */
@Injectable()
export class CrawlRobotsService {
  private readonly logger = new Logger(CrawlRobotsService.name);
  private readonly cache = new Map<
    string,
    { entry: IRobotsEntry; at: number }
  >();
  /** One fetch per host even when several callers race for the same rules. */
  private readonly inflight = new Map<string, Promise<IRobotsEntry>>();

  public async isAllowed(url: string): Promise<boolean> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return true;
    }

    const entry = await this._entry(parsed.hostname.toLowerCase());
    return allows(entry, `${parsed.pathname}${parsed.search}`);
  }

  /** Sync, cache-only: the drain reads it inside its throttle check. */
  public cachedCrawlDelayMs(host: string): number {
    const cached = this.cache.get(host.toLowerCase());
    if (!cached || Date.now() - cached.at >= ROBOTS_CACHE_MS) return 0;
    return cached.entry.crawlDelayMs;
  }

  private async _entry(host: string): Promise<IRobotsEntry> {
    const cached = this.cache.get(host);
    if (cached && Date.now() - cached.at < ROBOTS_CACHE_MS) {
      return cached.entry;
    }

    const running = this.inflight.get(host);
    if (running) return running;

    const pending = this._fetch(host)
      .then((entry) => {
        this.cache.set(host, { entry, at: Date.now() });
        return entry;
      })
      .finally(() => {
        this.inflight.delete(host);
      });
    this.inflight.set(host, pending);
    return pending;
  }

  /**
   * Deliberate deviation from RFC 9309: a 5xx, network failure or stateless
   * fetch error allows the crawl (with a warning) instead of disallowing
   * everything, so a flaky robots.txt never hides a company. 401/403 stay
   * disallowed to remain polite; 429 is thrown so the host pause ladder runs.
   */
  private async _fetch(host: string): Promise<IRobotsEntry> {
    try {
      const { text } = await safeFetch(`https://${host}/robots.txt`, {
        maxRedirects: 5,
      });
      return parseRobots(text);
    } catch (error) {
      if (error instanceof CrawlFetchError) {
        if (error.status === 429) throw error;
        if (error.status === 401 || error.status === 403) {
          return {
            rules: [{ allow: false, pattern: "/", length: 1 }],
            crawlDelayMs: 0,
          };
        }
        if (
          error.status !== undefined &&
          error.status >= 400 &&
          error.status < 500
        ) {
          return EMPTY_ENTRY;
        }
      }

      this.logger.warn("robots.txt unavailable, allowing crawl", {
        host,
        message: error instanceof Error ? error.message : String(error),
      });
      return EMPTY_ENTRY;
    }
  }
}
