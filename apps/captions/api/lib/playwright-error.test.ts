import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { isMissingBrowserError, VERIFIED_PLAYWRIGHT_VERSION } from "./playwright-error";

const require = createRequire(import.meta.url);

describe("isMissingBrowserError", () => {
  it("matches Playwright missing-browser error messages", () => {
    expect(
      isMissingBrowserError(
        new Error(
          "browserType.launch: Executable doesn't exist at /Users/tiny/Library/Caches/ms-playwright/chromium-1200/chrome\nPlease run the following command to download new browsers:\n  npx playwright install",
        ),
      ),
    ).toBe(true);
    expect(isMissingBrowserError("browserType.launch: Failed to launch chromium because executable doesn't exist at /nope")).toBe(true);
    expect(isMissingBrowserError({ message: "Please run the following command to download new browsers" })).toBe(true);
  });

  it("ignores unrelated launch or runtime errors", () => {
    expect(isMissingBrowserError(new Error("Target page, context or browser has been closed"))).toBe(false);
    expect(isMissingBrowserError(new Error("Cannot find package 'playwright-chromium'"))).toBe(false);
    expect(isMissingBrowserError("Timeout 10000ms exceeded")).toBe(false);
    expect(isMissingBrowserError(null)).toBe(false);
    expect(isMissingBrowserError(undefined)).toBe(false);
    expect(isMissingBrowserError({})).toBe(false);
  });

  it("pins installed playwright-chromium version and verifies real launch error still matches", async () => {
    const pkg = require("playwright-chromium/package.json") as { version: string };
    expect(pkg.version).toBe(VERIFIED_PLAYWRIGHT_VERSION);

    const { chromium } = await import("playwright-chromium");
    const err = await chromium.launch({ executablePath: "/nonexistent-creator-toolset-playwright-check" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(isMissingBrowserError(err)).toBe(true);
  });
});
