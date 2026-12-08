/**
 * Recognizes missing-browser launch errors from Playwright so caption exports and
 * design-page rendering share one matcher. The tested error patterns are pinned to
 * `VERIFIED_PLAYWRIGHT_VERSION` in the colocated test file, alerting CI on upgrades.
 */
export const VERIFIED_PLAYWRIGHT_VERSION = "1.62.0";

const MISSING_BROWSER_PATTERNS: readonly RegExp[] = [
  /Executable doesn't exist/i,
  /Please run the following command to download new browsers/i,
];

/** True when `error` indicates the Playwright browser executable is not installed yet. */
export function isMissingBrowserError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : typeof (error as { message?: unknown } | null)?.message === "string"
          ? (error as { message: string }).message
          : "";
  return MISSING_BROWSER_PATTERNS.some((pattern) => pattern.test(message));
}
