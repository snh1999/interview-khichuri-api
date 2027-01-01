import { describe, expect, it } from "vitest";

import { getCookieSecurity } from "./cookie-security";

describe("getCookieSecurity", () => {
  it("uses cross-site secure cookies for https origins", () => {
    expect(getCookieSecurity("https://khichuri.example.com")).toEqual({
      useSecureCookies: true,
      defaultCookieAttributes: { sameSite: "none", secure: true },
    });
  });

  it("uses lax non-secure cookies for http origins", () => {
    expect(getCookieSecurity("http://localhost:8080")).toEqual({
      useSecureCookies: false,
      defaultCookieAttributes: { sameSite: "lax", secure: false },
    });
  });
});
