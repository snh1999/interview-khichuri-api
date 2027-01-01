import { Injectable, Logger } from "@nestjs/common";

import {
  CRAWL_USER_AGENT,
  MAX_CRAWL_DELAY_MS,
  ROBOTS_CACHE_MS,
  ROBOTS_FALLBACK_TTL_MS,
} from "./crawl.constants";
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
  /** Shortened for a guessed entry, so a failed fetch retries soon. */
  ttlMs?: number;
  /** Set when the block is not a rule (a 401/403), so the reason reads true. */
  reason?: string;
}

interface IRobotsGroup {
  agents: string[];
  rules: { key: string; value: string }[];
}

const EMPTY_ENTRY: IRobotsEntry = { rules: [], crawlDelayMs: 0 };
/** A fetch failure is cached briefly: one hiccup must not hide rules for a day. */
const FALLBACK_ENTRY: IRobotsEntry = {
  ...EMPTY_ENTRY,
  ttlMs: ROBOTS_FALLBACK_TTL_MS,
};

/** Only these keys belong to a group; `Sitemap:` must not split one. */
const GROUP_KEYS = new Set(["allow", "disallow", "crawl-delay"]);

interface IRobotsCacheEntry {
  entry: IRobotsEntry;
  at: number;
}

const isFresh = (cached: IRobotsCacheEntry): boolean =>
  Date.now() - cached.at < (cached.entry.ttlMs ?? ROBOTS_CACHE_MS);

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

interface IRobotsParseState {
  group: IRobotsGroup | null;
  groupHasRules: boolean;
}

const addRobotsLine = (
  line: string,
  state: IRobotsParseState,
  groups: IRobotsGroup[],
): void => {
  const separator = line.indexOf(":");
  if (separator < 0) return;
  const key = line.slice(0, separator).trim().toLowerCase();
  const value = line.slice(separator + 1).trim();

  if (key === "user-agent") {
    if (!state.group || state.groupHasRules) {
      state.group = { agents: [], rules: [] };
      groups.push(state.group);
      state.groupHasRules = false;
    }
    if (value) state.group.agents.push(value.toLowerCase());
    return;
  }

  if (state.group && GROUP_KEYS.has(key)) {
    state.group.rules.push({ key, value });
    state.groupHasRules = true;
  }
};

const applyCrawlDelay = (value: string, current: number): number => {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return current;
  return Math.min(Math.max(current, seconds * 1000), MAX_CRAWL_DELAY_MS);
};

const collectRobotsRules = (selected: IRobotsGroup[]): IRobotsEntry => {
  const rules: IRobotsRule[] = [];
  let crawlDelayMs = 0;

  for (const entry of selected) {
    for (const rule of entry.rules) {
      if (rule.key === "crawl-delay") {
        crawlDelayMs = applyCrawlDelay(rule.value, crawlDelayMs);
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

const parseRobots = (text: string): IRobotsEntry => {
  const groups: IRobotsGroup[] = [];
  const state: IRobotsParseState = { group: null, groupHasRules: false };

  for (const rawLine of text.split(/\r?\n/gu)) {
    const line = rawLine.replace(/#.*$/u, "").trim();
    if (line) addRobotsLine(line, state, groups);
  }

  const matchesToken = (agent: string): boolean =>
    agent !== "*" && agent === PRODUCT_TOKEN;

  // RFC 9309 §2.2.1: merge every matching group; use `*` only when none match.
  const selected = groups.filter((entry) => entry.agents.some(matchesToken));
  if (selected.length > 0) return collectRobotsRules(selected);
  return collectRobotsRules(
    groups.filter((entry) => entry.agents.includes("*")),
  );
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
 * robots.txt for every fetched page: ATS and JSON contract endpoints are never
 * requested here, but a drain fetches HTML whatever listed the job. A failure
 * allows the crawl and is cached briefly, so a flaky robots.txt neither hides
 * a company for long nor blocks it.
 */
@Injectable()
export class CrawlRobotsService {
  private readonly logger = new Logger(CrawlRobotsService.name);
  private readonly cache = new Map<string, IRobotsCacheEntry>();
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
    if (!cached || !isFresh(cached)) return 0;
    return cached.entry.crawlDelayMs;
  }

  /** Remaining life of the entry; 1 min floor so a stale guess retries. */
  public cachedTtlMs(host: string): number {
    const cached = this.cache.get(host.toLowerCase());
    if (!cached) return ROBOTS_FALLBACK_TTL_MS;
    const ttl = cached.entry.ttlMs ?? ROBOTS_CACHE_MS;
    return Math.max(ttl - (Date.now() - cached.at), 60_000);
  }

  /** Why the host is blocked when no rule does it (a 401/403 robots.txt). */
  public blockReason(host: string): string | undefined {
    const cached = this.cache.get(host.toLowerCase());
    if (!cached || !isFresh(cached)) return undefined;
    return cached.entry.reason;
  }

  private async _entry(host: string): Promise<IRobotsEntry> {
    const cached = this.cache.get(host);
    if (cached && isFresh(cached)) {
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
            // A challenge on robots.txt is a block, not a rule: say so and
            // retry it soon, since a bot check can pass later.
            ttlMs: ROBOTS_FALLBACK_TTL_MS,
            reason: `robots.txt returned ${error.status} (bot-blocked)`,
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
      return FALLBACK_ENTRY;
    }
  }
}
