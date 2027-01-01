import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../crawl.safe-fetch", async (importOriginal) => {
  const actual = await importOriginal<typeof SafeFetch>();
  return { ...actual, safeFetch: vi.fn() };
});

import { ATS_FETCH_DEADLINE_MS } from "../crawl.constants";
import {
  apiMappingSchema,
  applyMapping,
  fetchJsonListing,
  getPath,
  parseJsonPayload,
  trimApiSample,
} from "../crawl.json";
import { CrawlFetchError, safeFetch } from "../crawl.safe-fetch";
import type * as SafeFetch from "../crawl.safe-fetch";

const mapping = apiMappingSchema.parse({
  listPath: "data.jobs",
  idField: "id",
  urlField: "link",
  titleField: "role",
});

describe("getPath", () => {
  it("reads dotted keys and array indexes", () => {
    const payload = { data: { jobs: [{ role: "Dev" }] } };

    expect(getPath(payload, "data.jobs.0.role")).toBe("Dev");
    expect(getPath(payload, "")).toBe(payload);
    expect(getPath(payload, "data.missing.role")).toBeUndefined();
  });

  it("refuses prototype segments even when present in the payload", () => {
    expect(getPath(JSON.parse('{"__proto__":{"x":1}}'), "__proto__.x")).toBe(
      undefined,
    );
  });
});

describe("parseJsonPayload", () => {
  it("rejects a non-JSON body as a fetch failure", () => {
    expect(() => parseJsonPayload("<html>")).toThrow(CrawlFetchError);
  });
});

describe("applyMapping", () => {
  const payload = {
    data: {
      jobs: [
        { id: "1", role: " Backend Engineer ", link: "https://acme.test/1" },
        { id: "2", role: "Designer", link: "http://acme.test/2" },
        { id: "3", link: "https://acme.test/3" },
        { id: "1", role: "Duplicate", link: "https://acme.test/1" },
      ],
    },
  };

  it("keeps good rows and reports the bad ones", () => {
    const result = applyMapping(payload, mapping);

    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      externalId: "1",
      title: "Backend Engineer",
      url: "https://acme.test/1",
    });
    expect(result.problems).toHaveLength(2);
  });

  it("builds the URL from the template", () => {
    const result = applyMapping(
      { jobs: [{ slug: "abc", role: "Dev" }] },
      apiMappingSchema.parse({
        listPath: "jobs",
        idField: "slug",
        titleField: "role",
        urlTemplate: "https://acme.test/jobs/{id}",
      }),
    );

    expect(result.items[0]?.url).toBe("https://acme.test/jobs/abc");
    expect(result.items[0]?.externalId).toBe("abc");
  });

  it("fills a description template with the finished job URL", () => {
    const result = applyMapping(
      { jobs: [{ role: "A", slug: "backend" }] },
      apiMappingSchema.parse({
        listPath: "jobs",
        titleField: "role",
        urlTemplate: "https://a.test/jobs/{slug}",
        descriptionTemplate: "Apply at {url}",
      }),
    );

    expect(result.items[0]?.description).toBe(
      "Apply at https://a.test/jobs/backend",
    );
  });

  it("prefers a description field over the template", () => {
    const result = applyMapping(
      { jobs: [{ role: "A", slug: "backend", body: "Real description" }] },
      apiMappingSchema.parse({
        listPath: "jobs",
        titleField: "role",
        urlTemplate: "https://a.test/jobs/{slug}",
        descriptionField: "body",
        descriptionTemplate: "Apply at {url}",
      }),
    );

    expect(result.items[0]?.description).toBe("Real description");
  });

  it("hashes the URL when the payload has no id field", () => {
    const result = applyMapping(
      { jobs: [{ role: "Dev", link: "https://acme.test/1" }] },
      apiMappingSchema.parse({
        listPath: "jobs",
        titleField: "role",
        urlField: "link",
      }),
    );

    expect(result.items[0]?.externalId).toMatch(/^[a-f0-9]{64}$/);
  });

  it("skips the requested leading rows", () => {
    const result = applyMapping(
      {
        jobs: [
          { role: "Header row", link: "https://acme.test/0" },
          { role: "Real job", link: "https://acme.test/1" },
        ],
      },
      apiMappingSchema.parse({
        listPath: "jobs",
        titleField: "role",
        urlField: "link",
        skipFirst: 1,
      }),
    );

    expect(result.items.map((item) => item.title)).toEqual(["Real job"]);
  });

  it("numbers a problem row by its position in the source array", () => {
    const result = applyMapping(
      {
        jobs: [
          { role: "Header row", link: "https://acme.test/0" },
          { link: "https://acme.test/1" },
        ],
      },
      apiMappingSchema.parse({
        listPath: "jobs",
        titleField: "role",
        urlField: "link",
        skipFirst: 1,
      }),
    );

    expect(result.problems[0]?.reason).toContain("Row 1:");
  });

  it("turns an unreadable list into one problem, not a throw", () => {
    expect(applyMapping({ data: {} }, mapping)).toEqual({
      items: [],
      problems: [{ field: "data.jobs", reason: "Expected an array of jobs" }],
      unreadable: true,
    });
  });
});

describe("fetchJsonListing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("follows the page parameter and stops on an empty page", async () => {
    vi.mocked(safeFetch)
      .mockResolvedValueOnce({
        text: JSON.stringify({
          jobs: [{ role: "A", link: "https://a.test/1" }],
        }),
      } as never)
      .mockResolvedValueOnce({ text: JSON.stringify({ jobs: [] }) } as never);

    const { items, complete } = await fetchJsonListing({
      apiUrl: "https://a.test/api",
      apiMapping: {
        listPath: "jobs",
        titleField: "role",
        urlField: "link",
        pageParam: "page",
        maxPages: 3,
      },
    });

    expect(items).toHaveLength(1);
    expect(complete).toBe(true);
    expect(vi.mocked(safeFetch).mock.calls[1]?.[0]).toBe(
      "https://a.test/api?page=2",
    );
    // A JSON board is as large as an ATS one: it gets the long deadline too.
    expect(vi.mocked(safeFetch).mock.calls[0]?.[1]).toMatchObject({
      deadlineMs: ATS_FETCH_DEADLINE_MS,
    });
  });

  it("paginates until the source runs out when no cap is set", async () => {
    vi.mocked(safeFetch)
      .mockResolvedValueOnce({
        text: JSON.stringify({
          jobs: [{ role: "A", link: "https://a.test/1" }],
        }),
      } as never)
      .mockResolvedValueOnce({ text: JSON.stringify({ jobs: [] }) } as never);

    const { items, complete } = await fetchJsonListing({
      apiUrl: "https://a.test/api",
      apiMapping: {
        listPath: "jobs",
        titleField: "role",
        urlField: "link",
        pageParam: "page",
      },
    });

    expect(items).toHaveLength(1);
    expect(complete).toBe(true);
    expect(vi.mocked(safeFetch)).toHaveBeenCalledTimes(2);
  });

  it("stops when a page adds nothing instead of refetching it", async () => {
    vi.mocked(safeFetch).mockResolvedValue({
      text: JSON.stringify({ jobs: [{ role: "A", link: "https://a.test/1" }] }),
    } as never);

    const { items, complete } = await fetchJsonListing({
      apiUrl: "https://a.test/api",
      apiMapping: {
        listPath: "jobs",
        titleField: "role",
        urlField: "link",
        pageParam: "page",
        maxPages: 5,
      },
    });

    expect(items).toHaveLength(1);
    expect(vi.mocked(safeFetch)).toHaveBeenCalledTimes(2);
    // The source ignored `pageParam` and repeated page one: the rest of the
    // board was never read, so the listing must not be diffed as complete.
    expect(complete).toBe(false);
  });

  it("keeps the listing complete when the source ends with an empty page", async () => {
    vi.mocked(safeFetch)
      .mockResolvedValueOnce({
        text: JSON.stringify({
          jobs: [{ role: "A", link: "https://a.test/1" }],
        }),
      } as never)
      .mockResolvedValueOnce({ text: JSON.stringify({ jobs: [] }) } as never);

    const { items, complete } = await fetchJsonListing({
      apiUrl: "https://a.test/api",
      apiMapping: {
        listPath: "jobs",
        titleField: "role",
        urlField: "link",
        pageParam: "page",
        maxPages: 5,
      },
    });

    expect(items).toHaveLength(1);
    expect(complete).toBe(true);
  });

  it("fails when the first page has no job array", async () => {
    vi.mocked(safeFetch).mockResolvedValue({
      text: JSON.stringify({ error: "rate limited" }),
    } as never);

    await expect(
      fetchJsonListing({
        apiUrl: "https://a.test/api",
        apiMapping: {
          listPath: "jobs",
          titleField: "role",
          urlField: "link",
          pageParam: "page",
          maxPages: 3,
        },
      }),
    ).rejects.toThrow("API source page 1 has no job array");
  });

  it("keeps the first page and reports it incomplete when a later page is unreadable", async () => {
    vi.mocked(safeFetch)
      .mockResolvedValueOnce({
        text: JSON.stringify({
          jobs: [{ role: "A", link: "https://a.test/1" }],
        }),
      } as never)
      .mockResolvedValueOnce({
        text: JSON.stringify({ error: "rate limited" }),
      } as never);

    const { items, complete } = await fetchJsonListing({
      apiUrl: "https://a.test/api",
      apiMapping: {
        listPath: "jobs",
        titleField: "role",
        urlField: "link",
        pageParam: "page",
        maxPages: 3,
      },
    });

    expect(items).toHaveLength(1);
    expect(complete).toBe(false);
  });

  it("keeps the first page and reports it incomplete when a later page fails", async () => {
    vi.mocked(safeFetch)
      .mockResolvedValueOnce({
        text: JSON.stringify({
          jobs: [{ role: "A", link: "https://a.test/1" }],
        }),
      } as never)
      .mockRejectedValueOnce(
        new CrawlFetchError("Fetch failed with status 503"),
      );

    const { items, complete } = await fetchJsonListing({
      apiUrl: "https://a.test/api",
      apiMapping: {
        listPath: "jobs",
        titleField: "role",
        urlField: "link",
        pageParam: "page",
        maxPages: 3,
      },
    });

    expect(items).toHaveLength(1);
    expect(complete).toBe(false);
  });

  it("treats a 404 past the last page as the end of the data", async () => {
    vi.mocked(safeFetch)
      .mockResolvedValueOnce({
        text: JSON.stringify({
          jobs: [{ role: "A", link: "https://a.test/1" }],
        }),
      } as never)
      .mockRejectedValueOnce(
        new CrawlFetchError("Fetch failed with status 404", { status: 404 }),
      );

    const { items, complete } = await fetchJsonListing({
      apiUrl: "https://a.test/api",
      apiMapping: {
        listPath: "jobs",
        titleField: "role",
        urlField: "link",
        pageParam: "page",
        maxPages: 3,
      },
    });

    // Past the last page is "no more", not a partial view.
    expect(items).toHaveLength(1);
    expect(complete).toBe(true);
  });

  it("keeps the first page when a later page is not valid JSON", async () => {
    vi.mocked(safeFetch)
      .mockResolvedValueOnce({
        text: JSON.stringify({
          jobs: [{ role: "A", link: "https://a.test/1" }],
        }),
      } as never)
      .mockResolvedValueOnce({ text: "<html>not json</html>" } as never);

    const { items, complete } = await fetchJsonListing({
      apiUrl: "https://a.test/api",
      apiMapping: {
        listPath: "jobs",
        titleField: "role",
        urlField: "link",
        pageParam: "page",
        maxPages: 3,
      },
    });

    // A failed fetch on page 2 keeps page 1; bad JSON must behave the same.
    expect(items).toHaveLength(1);
    expect(complete).toBe(false);
  });

  it("reports an incomplete listing when a page skips a row", async () => {
    vi.mocked(safeFetch).mockResolvedValue({
      text: JSON.stringify({
        jobs: [{ role: "A", link: "https://a.test/1" }, { role: "B" }],
      }),
    } as never);

    const { items, complete } = await fetchJsonListing({
      apiUrl: "https://a.test/api",
      apiMapping: {
        listPath: "jobs",
        titleField: "role",
        urlField: "link",
      },
    });

    // The skipped row may be a live job, so this view cannot close anything.
    expect(items).toHaveLength(1);
    expect(complete).toBe(false);
  });

  it("reports an incomplete listing when the page cap is reached", async () => {
    vi.mocked(safeFetch)
      .mockResolvedValueOnce({
        text: JSON.stringify({
          jobs: [{ role: "A", link: "https://a.test/1" }],
        }),
      } as never)
      .mockResolvedValueOnce({
        text: JSON.stringify({
          jobs: [{ role: "B", link: "https://a.test/2" }],
        }),
      } as never);

    const { items, complete } = await fetchJsonListing({
      apiUrl: "https://a.test/api",
      apiMapping: {
        listPath: "jobs",
        titleField: "role",
        urlField: "link",
        pageParam: "page",
        maxPages: 2,
      },
    });

    expect(items).toHaveLength(2);
    expect(complete).toBe(false);
  });

  it("applies skipFirst to the first page only", async () => {
    vi.mocked(safeFetch)
      .mockResolvedValueOnce({
        text: JSON.stringify({
          jobs: [
            { role: "Legal notice", link: "https://a.test/notice" },
            { role: "A", link: "https://a.test/1" },
          ],
        }),
      } as never)
      .mockResolvedValueOnce({
        text: JSON.stringify({
          jobs: [{ role: "B", link: "https://a.test/2" }],
        }),
      } as never);

    const { items } = await fetchJsonListing({
      apiUrl: "https://a.test/api",
      apiMapping: {
        listPath: "jobs",
        titleField: "role",
        urlField: "link",
        skipFirst: 1,
        pageParam: "page",
        maxPages: 2,
      },
    });

    expect(items.map((item) => item.title)).toEqual(["A", "B"]);
  });

  it("resolves a relative row URL against the career page", () => {
    const result = applyMapping(
      { data: { jobs: [{ role: "A", link: "/jobs/1" }] } },
      mapping,
      "https://a.test/careers",
    );

    expect(result.items[0]?.url).toBe("https://a.test/jobs/1");
  });

  it("fills urlTemplate placeholders from the row, keeping {id}", () => {
    const result = applyMapping(
      { jobs: [{ role: "A", slug: "backend", id: 7 }] },
      apiMappingSchema.parse({
        listPath: "jobs",
        titleField: "role",
        idField: "id",
        urlTemplate: "https://a.test/jobs/{slug}-{id}",
      }),
    );

    expect(result.items[0]?.url).toBe("https://a.test/jobs/backend-7");
    expect(result.items[0]?.externalId).toBe("7");
  });

  it("encodes a template value so it stays one path segment", () => {
    const result = applyMapping(
      { jobs: [{ role: "A", slug: "a b/c", id: 1 }] },
      apiMappingSchema.parse({
        listPath: "jobs",
        titleField: "role",
        idField: "id",
        urlTemplate: "https://a.test/jobs/{slug}",
      }),
    );

    expect(result.items[0]?.url).toBe("https://a.test/jobs/a%20b%2Fc");
  });

  it("drops a row whose urlTemplate placeholder has no value", () => {
    const result = applyMapping(
      { jobs: [{ role: "A" }, { role: "B", slug: "b" }] },
      apiMappingSchema.parse({
        listPath: "jobs",
        titleField: "role",
        urlTemplate: "https://a.test/jobs/{slug}",
      }),
    );

    expect(result.items.map((item) => item.url)).toEqual([
      "https://a.test/jobs/b",
    ]);
    expect(result.problems[0]?.reason).toMatch(/invalid https URL/);
  });

  it("drops every row of a template with no placeholder at all", () => {
    const result = applyMapping(
      { jobs: [{ role: "A" }, { role: "B" }] },
      apiMappingSchema.parse({
        listPath: "jobs",
        titleField: "role",
        urlTemplate: "https://a.test/jobs/",
      }),
    );

    expect(result.items).toEqual([]);
    expect(result.problems).toHaveLength(2);
  });

  it("throws when the source yields no jobs", async () => {
    vi.mocked(safeFetch).mockResolvedValue({
      text: JSON.stringify({ jobs: [] }),
    } as never);

    await expect(
      fetchJsonListing({
        apiUrl: "https://a.test/api",
        apiMapping: { listPath: "jobs", titleField: "role" },
      }),
    ).rejects.toMatchObject({ kind: "no_candidates" });
  });

  it("refuses a missing URL or invalid mapping", async () => {
    await expect(
      fetchJsonListing({ apiUrl: null, apiMapping: mapping }),
    ).rejects.toBeInstanceOf(CrawlFetchError);
    await expect(
      fetchJsonListing({ apiUrl: "https://a.test", apiMapping: {} }),
    ).rejects.toBeInstanceOf(CrawlFetchError);
  });
});

describe("trimApiSample", () => {
  it("keeps the surrounding keys so the proposed list path resolves", () => {
    const sample = trimApiSample({
      data: { jobs: [{ role: "Dev", link: "https://a.test/1" }] },
    });

    expect(sample).toEqual({
      data: { jobs: [{ role: "Dev", link: "https://a.test/1" }] },
    });
  });

  it("keeps the first rows and shortens long strings", () => {
    const sample = trimApiSample([
      { description: "x".repeat(500), index: 0 },
      { description: "y", index: 1 },
      { description: "z", index: 2 },
    ]);

    expect(sample).toHaveLength(2);
    expect(
      ((sample as { description: string }[])[0]?.description ?? "").length,
    ).toBeLessThan(210);
  });
});
