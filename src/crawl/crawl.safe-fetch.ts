import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { PassThrough, Readable, pipeline } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

import { Agent, request } from "undici";

import { isBlockedHostname, isPrivateIp } from "@/src/gen-ai/provider-url";

import {
  ALLOWED_CONTENT_TYPES,
  CRAWL_USER_AGENT,
  FETCH_DEADLINE_MS,
  MAX_BODY_BYTES,
  MAX_REDIRECTS,
} from "./crawl.constants";

const TIMEOUT_MESSAGE = "Fetch timed out";

export type TCrawlFailureKind =
  | "js_rendered"
  | "no_candidates"
  | "ai_unavailable"
  | "blocked"
  | "close_guard"
  | "fetch_failed";

interface ICrawlFetchErrorExtra {
  status?: number;
  retryAfterMs?: number;
  retryable?: boolean;
  kind?: TCrawlFailureKind;
}

export class CrawlFetchError extends Error {
  public readonly status?: number;
  public readonly retryAfterMs?: number;
  public readonly retryable: boolean;
  public readonly kind?: TCrawlFailureKind;

  public constructor(message: string, extra: ICrawlFetchErrorExtra = {}) {
    super(message);
    this.name = "CrawlFetchError";
    this.status = extra.status;
    this.retryAfterMs = extra.retryAfterMs;
    this.retryable = extra.retryable ?? false;
    this.kind = extra.kind;
  }
}

// gzip/deflate failures use `Z_*` codes; Node reports brotli ones as
// `ERR__ERROR_FORMAT_*`, so `ERR_BROTLI` alone never matches.
// `Z_BUF_ERROR` ("unexpected end of file") is a truncated download, not
// corruption: a connection dropped mid-body must stay retryable, so it is
// excluded here. `Z_DATA_ERROR` (garbage/bad checksum) and `Z_NEED_DICT` stay
// terminal.
const DECODE_ERROR_CODE = /^(?:Z_(?!BUF_ERROR$)|ERR__ERROR|ERR_BROTLI)/u;

const isDecodeError = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && DECODE_ERROR_CODE.test(code);
};

export interface TFetchResult {
  url: string;
  contentType: string;
  text: string;
}

interface IPinnedHost {
  ip: string;
  family: number;
}

const parseHttpsUrl = (value: string): URL => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new CrawlFetchError("URL is not valid");
  }

  if (url.protocol !== "https:") {
    throw new CrawlFetchError("Only https URLs can be crawled");
  }
  if (url.username || url.password) {
    throw new CrawlFetchError("URL must not include credentials");
  }
  url.hash = "";
  return url;
};

/** Resolves once and pins the address the socket may connect to. */
const resolvePublicHost = async (url: URL): Promise<IPinnedHost> => {
  const hostname = url.hostname
    .toLowerCase()
    .replace(/^\[|\]$/gu, "")
    .replace(/\.$/u, "");

  if (isBlockedHostname(hostname)) {
    throw new CrawlFetchError("Host is not allowed");
  }

  const literal = isIP(hostname);
  if (literal) {
    if (isPrivateIp(hostname)) {
      throw new CrawlFetchError("Host is not allowed");
    }
    return { ip: hostname, family: literal };
  }

  let addresses: { address: string; family: number }[];
  try {
    addresses = await lookup(hostname, { all: true, order: "verbatim" });
  } catch {
    throw new CrawlFetchError("Host could not be resolved", {
      retryable: true,
    });
  }

  if (
    addresses.length === 0 ||
    addresses.some(({ address }) => isPrivateIp(address))
  ) {
    throw new CrawlFetchError("Host is not allowed");
  }

  // Prefer IPv4: a resolver that lists AAAA first would fail every connect on
  // IPv4-only egress and the host would climb the pause ladder for nothing.
  const pick = addresses.find(({ family }) => family === 4) ?? addresses[0];
  return { ip: pick.address, family: pick.family };
};

/** DNS lookup cannot be cancelled, so stop waiting for it at the deadline. */
const withDeadline = async <T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<T> => {
  if (signal.aborted) {
    throw new CrawlFetchError(TIMEOUT_MESSAGE, { retryable: true });
  }

  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(new CrawlFetchError(TIMEOUT_MESSAGE, { retryable: true }));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    return await Promise.race([work, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
};

const pinnedAgent = ({ ip, family }: IPinnedHost): Agent =>
  new Agent({
    connect: {
      // undici hands this to net.connect, which asks for a single address.
      lookup: (_hostname, options, callback) => {
        if ((options as { all?: boolean }).all) {
          (
            callback as unknown as (
              error: Error | null,
              addresses: { address: string; family: number }[],
            ) => void
          )(null, [{ address: ip, family }]);
          return;
        }
        (
          callback as unknown as (
            error: Error | null,
            address: string,
            family: number,
          ) => void
        )(null, ip, family);
      },
    },
  });

const readCappedBody = async (
  body: AsyncIterable<Buffer | Uint8Array>,
  maxBytes: number,
  signal: AbortSignal,
  charset?: string,
): Promise<string> => {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of body) {
    if (signal.aborted) {
      throw new CrawlFetchError(TIMEOUT_MESSAGE, { retryable: true });
    }
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) {
      throw new CrawlFetchError(
        `Response body exceeds the ${Math.round(maxBytes / 1024 / 1024)} MB cap`,
      );
    }
    chunks.push(buffer);
  }

  const buffer = Buffer.concat(chunks);
  if (charset) {
    try {
      return new TextDecoder(charset).decode(buffer);
    } catch {
      // An unknown or mislabelled charset must not fail the fetch.
    }
  }
  return buffer.toString("utf8");
};

const DECODERS = {
  br: createBrotliDecompress,
  deflate: createInflate,
  gzip: createGunzip,
  "x-gzip": createGunzip,
} as const;

const decodeBody = (
  body: AsyncIterable<Buffer | Uint8Array>,
  encoding: string,
): AsyncIterable<Buffer | Uint8Array> => {
  if (!encoding || encoding === "identity") return body;

  const decoder = DECODERS[encoding as keyof typeof DECODERS];
  const output = new PassThrough();
  // `pipeline` forwards source and decoder errors to the consumer;
  // `pipe` alone leaves a source-stream error unhandled and can crash the process.
  pipeline(Readable.from(body), decoder(), output, () => {
    // Errors are delivered through `output`; this only swallows teardown.
  });
  return output;
};

type TResponse = Awaited<ReturnType<typeof request>>;

const redirectTarget = async (
  response: TResponse,
  url: URL,
): Promise<URL | null> => {
  const location = response.headers.location;
  if (
    response.statusCode < 300 ||
    response.statusCode >= 400 ||
    typeof location !== "string"
  ) {
    return null;
  }
  await response.body.dump();
  let next: string;
  try {
    next = new URL(location, url).toString();
  } catch {
    // A malformed Location is permanent: retrying the same hop cannot fix it.
    throw new CrawlFetchError("Redirect location is not a valid URL");
  }
  return parseHttpsUrl(next);
};

const assertSuccessStatus = async (response: TResponse): Promise<void> => {
  if (response.statusCode >= 200 && response.statusCode < 300) return;
  await response.body.dump();
  const status = response.statusCode;
  const retryAfter = Number(response.headers["retry-after"]);
  throw new CrawlFetchError(`Fetch failed with status ${status}`, {
    status,
    retryAfterMs: Number.isFinite(retryAfter) ? retryAfter * 1000 : undefined,
    retryable:
      status === 403 || status === 408 || status === 429 || status >= 500,
    kind: status === 403 || status === 429 ? "blocked" : "fetch_failed",
  });
};

interface IContentInfo {
  contentType: string;
  charset?: string;
  encoding: string;
}

const validateContent = async (response: TResponse): Promise<IContentInfo> => {
  const contentTypeHeader = String(response.headers["content-type"] ?? "");
  const contentType = contentTypeHeader.split(";")[0].trim().toLowerCase();
  // The body is not always UTF-8: legacy pages declare windows-1252.
  const charset = /charset\s*=\s*["']?([^;"'\s]+)/iu.exec(
    contentTypeHeader,
  )?.[1];

  // A JSON source may declare a vendor type (`application/vnd.api+json`).
  if (
    !(ALLOWED_CONTENT_TYPES as readonly string[]).includes(contentType) &&
    !contentType.endsWith("+json")
  ) {
    await response.body.dump();
    throw new CrawlFetchError(`Unsupported content type "${contentType}"`);
  }

  // undici's `request` does not decompress; decode gzip/brotli/deflate
  // ourselves so the byte cap applies to the expanded body.
  const encoding = String(response.headers["content-encoding"] ?? "")
    .trim()
    .toLowerCase();
  if (
    encoding &&
    encoding !== "identity" &&
    !Object.hasOwn(DECODERS, encoding)
  ) {
    await response.body.dump();
    throw new CrawlFetchError(`Unsupported content encoding "${encoding}"`);
  }

  return { contentType, charset, encoding };
};

const readResponseBody = async (
  response: TResponse,
  encoding: string,
  maxBytes: number,
  deadline: AbortSignal,
  charset: string | undefined,
): Promise<string> => {
  try {
    return await readCappedBody(
      decodeBody(response.body, encoding),
      maxBytes,
      deadline,
      charset,
    );
  } catch (error) {
    if (error instanceof CrawlFetchError) throw error;
    if (isDecodeError(error)) {
      throw new CrawlFetchError(`Could not decode ${encoding} body`);
    }
    throw new CrawlFetchError("Connection lost while reading the body", {
      retryable: true,
    });
  }
};

/**
 * Fetches a public https URL: no private addresses, redirects revalidated one
 * hop at a time, 10s total deadline, 2 MB cap after decompression by default.
 */
const toCrawlFetchError = (error: unknown): CrawlFetchError => {
  if (error instanceof CrawlFetchError) return error;
  if (error instanceof Error && error.name === "TimeoutError") {
    return new CrawlFetchError(TIMEOUT_MESSAGE, { retryable: true });
  }
  return new CrawlFetchError(
    error instanceof Error ? error.message : String(error),
    { retryable: true },
  );
};

const fetchHop = async (
  url: URL,
  agent: Agent,
  deadline: AbortSignal,
  maxBytes: number,
): Promise<{ next: URL } | TFetchResult> => {
  try {
    const response = await request(url, {
      dispatcher: agent,
      signal: deadline,
      headers: {
        "user-agent": CRAWL_USER_AGENT,
        accept: ALLOWED_CONTENT_TYPES.join(", "),
      },
    });

    const next = await redirectTarget(response, url);
    if (next) return { next };

    await assertSuccessStatus(response);
    const { contentType, charset, encoding } = await validateContent(response);
    const text = await readResponseBody(
      response,
      encoding,
      maxBytes,
      deadline,
      charset,
    );
    return { url: url.toString(), contentType, text };
  } catch (error) {
    throw toCrawlFetchError(error);
  }
};

export const safeFetch = async (
  rawUrl: string,
  options: {
    maxBytes?: number;
    maxRedirects?: number;
    /** Whole-body deadline; an ATS board needs more than a page. */
    deadlineMs?: number;
    /** Called for each redirect destination; returning false stops the fetch. */
    allowRedirect?: (url: string) => Promise<boolean>;
  } = {},
): Promise<TFetchResult> => {
  const maxBytes = options.maxBytes ?? MAX_BODY_BYTES;
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;
  const deadline = AbortSignal.timeout(options.deadlineMs ?? FETCH_DEADLINE_MS);
  let url = parseHttpsUrl(rawUrl);

  for (let hop = 0; hop <= maxRedirects; hop++) {
    // The first URL is checked by the caller; every redirect hop is not.
    if (
      hop > 0 &&
      options.allowRedirect &&
      !(await options.allowRedirect(url.toString()))
    ) {
      throw new CrawlFetchError("Redirect destination is not allowed", {
        kind: "blocked",
      });
    }

    const agent = pinnedAgent(
      await withDeadline(resolvePublicHost(url), deadline),
    );

    try {
      const result = await fetchHop(url, agent, deadline, maxBytes);
      if ("next" in result) {
        url = result.next;
        continue;
      }
      return result;
    } finally {
      await agent.close();
    }
  }

  throw new CrawlFetchError("Too many redirects");
};
