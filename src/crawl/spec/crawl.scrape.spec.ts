import { describe, expect, it } from "vitest";

import { hashListing } from "../crawl.constants";
import {
  extractAnchors,
  extractJobPostingDescription,
  extractJobPostings,
  extractMainText,
  hostMatches,
  htmlToText,
  htmlToTextOfEscaped,
  looksLikeSpaShell,
  scrapeListing,
} from "../crawl.scrape";

const BASE = "https://careers.example.com/jobs";

const posting = {
  "@context": "https://schema.org",
  "@type": "JobPosting",
  title: "Backend Engineer",
  url: "https://careers.example.com/jobs/backend?utm_source=feed",
  identifier: { "@type": "PropertyValue", value: "gh-42" },
  jobLocation: { address: { addressLocality: "Berlin", addressCountry: "DE" } },
  description: "<p>Build <strong>APIs</strong>.</p>",
};

describe("htmlToText", () => {
  it("drops noise elements, comments and attributes", () => {
    const html = `
      <!-- hidden -->
      <style>body { color: red }</style>
      <script>alert("x")</script>
      <noscript>enable js</noscript>
      <iframe src="https://evil.test"></iframe>
      <object data="x"></object>
      <embed src="y" />
      <form><input value="secret"></form>
      <p onclick="steal()">Hello &amp; welcome</p>
    `;

    const text = htmlToText(html);

    expect(text).toBe("Hello & welcome");
    expect(text).not.toContain("alert");
    expect(text).not.toContain("enable js");
    expect(text).not.toContain("secret");
    expect(text).not.toContain("onclick");
  });

  it("keeps the text of a page wrapped in a form", () => {
    // Old ASP.NET WebForms wraps the entire body in one <form runat="server">.
    expect(
      htmlToText('<form id="form1" runat="server"><p>Job body</p></form>'),
    ).toBe("Job body");
  });

  it("drops form controls that carry no posting text", () => {
    const html = `<div>
      <select><option>Bangladesh</option><option>Nepal</option></select>
      <button>Apply now</button>
      <p>Job body</p>
    </div>`;

    const text = htmlToText(html);

    expect(text).toBe("Job body");
    expect(text).not.toContain("Bangladesh");
  });

  it("keeps table cells apart", () => {
    const html = `<table><tr><td>Location</td><td>Dhaka</td></tr></table>`;

    // The cells must not glue into one word.
    expect(htmlToText(html)).toBe("Location\n\nDhaka");
  });

  it("collapses whitespace and strips NUL bytes", () => {
    expect(htmlToText("<div>a\u0000   b</div>")).toBe("a b");
    expect(htmlToText("<p>one</p><p>two</p>")).toBe("one\n\ntwo");
  });

  it("caps at the caller's limit, so a caller can see it was cut", () => {
    const html = `<p>${"a".repeat(100)}</p>`;

    expect(htmlToText(html, 10)).toHaveLength(10);
    expect(htmlToText(html, 10).length).toBeLessThan(htmlToText(html).length);
  });

  it("keeps angle brackets that were escaped in the source", () => {
    expect(htmlToText("<p>Use List&lt;String&gt; here</p>")).toBe(
      "Use List<String> here",
    );
  });

  it("parses hostile unclosed tags without stalling", () => {
    const html = "<a ".repeat(50_000) + "<script ".repeat(50_000);
    const started = Date.now();

    htmlToText(html);
    extractAnchors(html, BASE);

    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("htmlToTextOfEscaped", () => {
  it("decodes HTML-escaped HTML from a board", () => {
    expect(htmlToTextOfEscaped("&lt;p&gt;Build &amp;amp; ship&lt;/p&gt;")).toBe(
      "Build & ship",
    );
  });

  it("leaves plain text alone", () => {
    expect(htmlToTextOfEscaped("Use List&lt;String&gt; here")).toBe(
      "Use List<String> here",
    );
  });
});

describe("extractMainText", () => {
  it("returns the main element only", () => {
    const html = `<html><body><nav>Menu</nav><main><p>Body</p></main><footer>Foot</footer></body></html>`;
    expect(extractMainText(html)).toBe("Body");
  });

  it("returns null without a main or article element", () => {
    expect(extractMainText("<html><body><p>Body</p></body></html>")).toBeNull();
  });

  it("returns the longest article when there is no main element", () => {
    const html = `<html><body>
      <article><p>Related: Designer</p></article>
      <article><p>${"Backend role. ".repeat(20)}</p></article>
    </body></html>`;

    expect(extractMainText(html)).toContain("Backend role.");
  });

  it("falls through to the article when the main element is empty", () => {
    const html = `<html><body>
      <main></main>
      <article><p>${"Backend role. ".repeat(20)}</p></article>
    </body></html>`;

    expect(extractMainText(html)).toContain("Backend role.");
  });
});

describe("extractJobPostings", () => {
  it("finds JobPosting nodes nested in @graph", () => {
    const html = `<script type="application/ld+json">${JSON.stringify({
      "@context": "https://schema.org",
      "@graph": [{ "@type": "WebSite" }, posting],
    })}</script>`;

    expect(extractJobPostings(html)).toHaveLength(1);
  });

  it("ignores broken JSON blocks", () => {
    const html = `<script type="application/ld+json">{ not json </script>`;
    expect(extractJobPostings(html)).toEqual([]);
  });

  it("extracts the sanitized description", () => {
    const html = `<script type="application/ld+json">${JSON.stringify(
      posting,
    )}</script>`;

    expect(extractJobPostingDescription(html)).toBe("Build APIs.");
  });
});

describe("extractAnchors", () => {
  it("keeps same-host job links and drops everything else", () => {
    const html = `
      <a href="/jobs/backend-engineer">Backend</a>
      <a href="https://careers.example.com/jobs/frontend?utm_source=x">Frontend</a>
      <a href="https://evil.test/jobs/backend">External</a>
      <a href="/blog/hiring">Blog</a>
      <a href="#top">Top</a>
      <a href="mailto:jobs@example.com">Mail</a>
    `;

    const anchors = extractAnchors(html, BASE);

    expect(anchors).toEqual([
      {
        url: "https://careers.example.com/jobs/backend-engineer",
        title: "Backend",
      },
      { url: "https://careers.example.com/jobs/frontend", title: "Frontend" },
    ]);
  });

  it("ignores the listing page and bare nav links", () => {
    const html = `
      <a href="/jobs">Jobs</a>
      <a href="/jobs/">All jobs</a>
      <a href="/careers">Careers</a>
      <a href="/apply">Apply</a>
      <a href="/jobs/backend">Backend</a>
    `;

    expect(extractAnchors(html, BASE)).toEqual([
      {
        url: "https://careers.example.com/jobs/backend",
        title: "Backend",
      },
    ]);
  });

  it("returns every same-host link in anyPath mode", () => {
    const html = `
      <a href="/careers">Careers</a>
      <a href="/team">Team</a>
      <a href="https://evil.test/team">External</a>
      <a href="/jobs/backend">Backend</a>
    `;

    expect(extractAnchors(html, BASE, true)).toEqual([
      { url: "https://careers.example.com/careers", title: "Careers" },
      { url: "https://careers.example.com/team", title: "Team" },
      { url: "https://careers.example.com/jobs/backend", title: "Backend" },
    ]);
  });

  it("keeps embedded-board links that share the listing path", () => {
    const html = `
      <a href="/careers?gh_jid=123">Backend</a>
      <a href="/careers?gh_jid=456">Frontend</a>
      <a href="/careers?ref=nav">All jobs</a>
    `;

    expect(extractAnchors(html, "https://acme.test/careers")).toEqual([
      { url: "https://acme.test/careers?gh_jid=123", title: "Backend" },
      { url: "https://acme.test/careers?gh_jid=456", title: "Frontend" },
    ]);
  });

  it("deduplicates repeated links", () => {
    const html = `
      <a href="/jobs/a">A</a>
      <a href="/jobs/a">A again</a>
    `;

    expect(extractAnchors(html, BASE)).toHaveLength(1);
  });

  it("stops at the depth cap instead of overflowing the stack", () => {
    const html = "<div>".repeat(50_000) + "<a href='/jobs/a'>A</a>";

    expect(extractAnchors(html, BASE)).toEqual([]);
  });

  it("accepts cross-host job links only for the allowlisted host", () => {
    const html = `
      <a href="https://app.novara.com.my/jobs/backend">Backend</a>
      <a href="https://evil.test/jobs/backend">External</a>
    `;

    expect(extractAnchors(html, BASE)).toEqual([]);
    expect(extractAnchors(html, BASE, false, "novara.com.my")).toEqual([
      {
        url: "https://app.novara.com.my/jobs/backend",
        title: "Backend",
      },
    ]);
  });

  it("matches the allowed host and its subdomains only", () => {
    expect(hostMatches("novara.com.my", "novara.com.my")).toBe(true);
    expect(hostMatches("app.novara.com.my", "*.novara.com.my")).toBe(true);
    expect(hostMatches("evilnovara.com.my", "novara.com.my")).toBe(false);
    expect(hostMatches("novara.com.my.evil.test", "novara.com.my")).toBe(false);
    expect(hostMatches("novara.com.my", null)).toBe(false);
    expect(hostMatches("novara.com.my", "")).toBe(false);
  });

  it("treats www and the apex as the same host", () => {
    expect(hostMatches("www.novara.com.my", "novara.com.my")).toBe(true);
    expect(hostMatches("novara.com.my", "www.novara.com.my")).toBe(true);
    expect(hostMatches("www.app.novara.com.my", "novara.com.my")).toBe(true);
  });

  it("derives a title from the URL for generic anchor labels", () => {
    const html = `
      <a href="https://app.novara.com.my/jobs/backend-engineer">Apply</a>
      <a href="https://app.novara.com.my/jobs/qa_lead">View details</a>
      <a href="/jobs/devops">Read more</a>
    `;

    expect(extractAnchors(html, BASE, false, "novara.com.my")).toEqual([
      {
        url: "https://app.novara.com.my/jobs/backend-engineer",
        title: "Backend Engineer",
      },
      {
        url: "https://app.novara.com.my/jobs/qa_lead",
        title: "Qa Lead",
      },
      { url: "https://careers.example.com/jobs/devops", title: "Devops" },
    ]);
  });

  it("keeps a non-generic anchor label as-is", () => {
    const html = `<a href="/jobs/backend">Senior Backend Engineer</a>`;

    expect(extractAnchors(html, BASE)).toEqual([
      {
        url: "https://careers.example.com/jobs/backend",
        title: "Senior Backend Engineer",
      },
    ]);
  });

  it("takes the title from a later link when the first is a button", () => {
    const html = `
      <a href="/jobs/backend">Apply</a>
      <a href="/jobs/backend">Senior Backend Engineer</a>
    `;

    expect(extractAnchors(html, BASE)).toEqual([
      {
        url: "https://careers.example.com/jobs/backend",
        title: "Senior Backend Engineer",
      },
    ]);
  });

  it("falls back to the URL for a query-addressed posting", () => {
    const html = `<a href="/careers?gh_jid=123">Apply</a>`;

    expect(extractAnchors(html, BASE)).toEqual([
      {
        url: "https://careers.example.com/careers?gh_jid=123",
        title: "https://careers.example.com/careers?gh_jid=123",
      },
    ]);
  });

  it("falls back to the URL when the slug has no letters", () => {
    const html = `<a href="/jobs/12345">Apply</a>`;

    expect(extractAnchors(html, BASE)).toEqual([
      {
        url: "https://careers.example.com/jobs/12345",
        title: "https://careers.example.com/jobs/12345",
      },
    ]);
  });
});

describe("looksLikeSpaShell", () => {
  it("flags an empty app root with almost no text", () => {
    expect(
      looksLikeSpaShell('<html><body><div id="root"></div></body></html>'),
    ).toBe(true);
    expect(looksLikeSpaShell("<app-root></app-root>")).toBe(true);
  });

  it("flags a root that holds only a spinner", () => {
    expect(
      looksLikeSpaShell(
        '<html><body><div id="root"><div class="spinner"></div></div></body></html>',
      ),
    ).toBe(true);
    expect(
      looksLikeSpaShell(
        '<html><body><app-root><div class="loading"></div></app-root></body></html>',
      ),
    ).toBe(true);
  });

  it("matches the app root id exactly", () => {
    expect(
      looksLikeSpaShell(
        '<html><body><div id="application-shell"></div></body></html>',
      ),
    ).toBe(false);
  });

  it("flags a noscript JavaScript notice", () => {
    expect(
      looksLikeSpaShell(
        "<html><body><noscript>You need to enable JavaScript.</noscript><div id='app'></div></body></html>",
      ),
    ).toBe(true);
  });

  it("ignores an app root when the page has real text", () => {
    const body = `<main>${"Senior backend role. ".repeat(30)}</main>`;

    expect(looksLikeSpaShell(`<div id="root">${body}</div>`)).toBe(false);
  });

  it("ignores a tiny page with no shell marker", () => {
    expect(
      looksLikeSpaShell("<html><body><p>Coming soon</p></body></html>"),
    ).toBe(false);
  });
});

describe("scrapeListing", () => {
  it("combines JSON-LD postings with anchors", () => {
    const html = `
      <script type="application/ld+json">${JSON.stringify(posting)}</script>
      <a href="/jobs/designer">Designer</a>
      <a href="/jobs/backend">Backend duplicate</a>
    `;

    const items = scrapeListing(html, BASE);

    expect(items).toEqual([
      {
        externalId: "gh-42",
        url: "https://careers.example.com/jobs/backend",
        title: "Backend Engineer",
        location: "Berlin, DE",
        description: "Build APIs.",
      },
      {
        externalId: null,
        url: "https://careers.example.com/jobs/designer",
        title: "Designer",
        location: null,
        description: null,
      },
    ]);
  });

  it("drops JSON-LD postings that point at another host", () => {
    const html = `<script type="application/ld+json">${JSON.stringify({
      ...posting,
      url: "https://evil.test/jobs/backend",
    })}</script>`;

    expect(scrapeListing(html, BASE)).toEqual([]);
  });

  it("treats www and the apex as the same host for JSON-LD", () => {
    const html = `<script type="application/ld+json">${JSON.stringify({
      ...posting,
      url: "https://careers.example.com/jobs/backend",
    })}</script>`;

    expect(
      scrapeListing(html, "https://www.careers.example.com/jobs"),
    ).toHaveLength(1);
  });

  it("keeps a cross-host JSON-LD posting for the allowlisted host", () => {
    const html = `<script type="application/ld+json">${JSON.stringify({
      ...posting,
      url: "https://app.novara.com.my/jobs/backend",
    })}</script>`;

    expect(scrapeListing(html, BASE, "novara.com.my")).toHaveLength(1);
    expect(scrapeListing(html, BASE, "other.test")).toEqual([]);
  });
});

describe("hashListing", () => {
  const item = {
    externalId: "1",
    url: "https://careers.example.com/jobs/a",
    title: "A",
    location: null,
    description: "one",
  };

  it("is independent of listing order and description", () => {
    const other = {
      ...item,
      externalId: "2",
      url: "https://careers.example.com/jobs/b",
    };

    expect(hashListing([item, other])).toBe(hashListing([other, item]));
    expect(hashListing([{ ...item, description: "changed" }])).toBe(
      hashListing([item]),
    );
  });

  it("changes when a URL changes", () => {
    expect(hashListing([item])).not.toBe(
      hashListing([{ ...item, url: "https://careers.example.com/jobs/c" }]),
    );
  });
});
