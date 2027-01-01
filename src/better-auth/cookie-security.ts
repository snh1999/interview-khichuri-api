/**
 * Cookie flags are derived from the public frontend origin, not NODE_ENV.
 * A production build served over plain http (self-host) must not emit
 * Secure/`__Secure-` cookies: the browser drops them, login appears to work,
 * and the session never persists. HTTPS keeps the cross-site settings the
 * Render deployment relies on.
 */
export interface TCookieSecurity {
  useSecureCookies: boolean;
  defaultCookieAttributes: {
    sameSite: "none" | "lax";
    secure: boolean;
  };
}

export const getCookieSecurity = (frontendUrl: string): TCookieSecurity => {
  const isHttps = new URL(frontendUrl).protocol === "https:";

  return {
    useSecureCookies: isHttps,
    defaultCookieAttributes: isHttps
      ? { sameSite: "none", secure: true }
      : { sameSite: "lax", secure: false },
  };
};
