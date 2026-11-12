import { afterEach, describe, expect, it } from "vitest";

import { isAppMode } from "./app-mode";

const original = process.env.IS_APP_MODE;

afterEach(() => {
  if (original === undefined) delete process.env.IS_APP_MODE;
  else process.env.IS_APP_MODE = original;
});

describe("isAppMode", () => {
  it("is on only for the exact string true", () => {
    process.env.IS_APP_MODE = "true";
    expect(isAppMode()).toBe(true);
  });

  it("is off when the value is unset", () => {
    delete process.env.IS_APP_MODE;
    expect(isAppMode()).toBe(false);
  });

  it("reads a falsy-looking string as off, not on", () => {
    for (const value of ["false", "0", "", "no", "TRUE"]) {
      process.env.IS_APP_MODE = value;
      expect(isAppMode()).toBe(false);
    }
  });
});
