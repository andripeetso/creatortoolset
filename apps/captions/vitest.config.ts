import { configDefaults, defineConfig } from "vitest/config";
import path from "path";

const templateRoot = path.resolve(import.meta.dirname);

const optInUnitE2e: [string, string][] = [
  ["SETUP_E2E", "api/setup-ui.e2e.test.ts"],
  ["DIALOG_E2E", "api/dialog-thin-strip.e2e.test.ts"],
];
const optInFfmpegE2e: [string, string][] = [
  ["EDITOR_E2E", "api/editor/editor-ui.e2e.test.ts"],
  ["LIBRARY_E2E", "api/library/library-ui.e2e.test.ts"],
];
const excludedE2e = [...optInUnitE2e, ...optInFfmpegE2e].filter(([k]) => process.env[k] !== "1").map(([, f]) => f);
const includedFfmpegE2e = optInFfmpegE2e.filter(([k]) => process.env[k] === "1").map(([, f]) => f);

// Test files that run ffmpeg (or the plug-in builder: lib/folder-plugins as its own program, scripts/plugin-build here). Under full-suite
// load they hit the 5 s default timeout, so they run in their own project, after the rest: at most 4 files at once,
// and a 30 s per-test timeout. Add a new ffmpeg test file here.
const ffmpegFiles = [
  "api/assistant.test.ts",
  "api/designs.test.ts",
  "api/mcp-tools/designs.test.ts",
  "api/mcp-tools/animation-style.test.ts",
  "api/editor/analyze.test.ts",
  "api/editor/animation-styles.test.ts",
  "api/editor/cards/step.test.ts",
  "api/editor/critique.test.ts",
  "api/editor/finished-finals.test.ts",
  "api/editor/generate.test.ts",
  "api/editor/grade.test.ts",
  "api/editor/index.test.ts",
  "api/editor/junk.test.ts",
  "api/editor/plan-render.test.ts",
  "api/editor/plan.test.ts",
  "api/editor/preview.test.ts",
  "api/editor/revise.symbolic.test.ts",
  "api/editor/sandbox/sandbox.e2e.test.ts",
  "api/editor/voice-mix.test.ts",
  "api/editor/sync.test.ts",
  "api/enhance.test.ts",
  "api/lib/folder-plugins.test.ts",
  "api/lib/play-copies.test.ts",
  "api/library/media/probe.test.ts",
  "api/library/media/proxy.test.ts",
  "api/library/describe.test.ts",
  "api/library/fingerprint.test.ts",
  "api/library/look.test.ts",
  "api/library/media/media.test.ts",
  "api/library/media/place.test.ts",
  "api/library/search.test.ts",
  "api/library/shares.test.ts",
  "api/library/shots.test.ts",
  "api/library/similar.test.ts",
  "api/library/transcribe.test.ts",
  "api/mcp-tools/notes.test.ts",
  "api/mcp-tools/captions.test.ts",
  "api/mcp-tools/captions-export.test.ts",
  "api/projects-handover.test.ts",
  "api/review-library.test.ts",
  "api/review-stop.test.ts",
  "api/review.test.ts",
  "api/transcribe-computers.test.ts",
  "api/work/e2e.test.ts",
  "api/work/library.test.ts",
  "api/work/restart.test.ts",
  "api/work/seams.test.ts",
  "api/work/tasks-sound.test.ts",
  "api/work/tasks/caption-studio.test.ts",
  "api/work/tasks/export.test.ts",
  "api/work/tasks/media-tasks.test.ts",
  // real ffmpeg with no timeouts of their own: the files the full runs kept timing out (11-19)
  "api/library/collections.test.ts",
  "api/library/editor-row.test.ts",
  "api/library/organize.test.ts",
  "api/library/pictures.test.ts",
  "api/library/shoots.test.ts",
  "api/library/similar-posted.test.ts",
  "api/library/timeline.test.ts",
  "api/mcp-tools/review-links.test.ts",
  "api/review-frame.test.ts",
  "api/transcribe-mic.test.ts",
  "api/work/look.test.ts",
  "api/work/pictures.test.ts",
  "scripts/plugin-build.test.mjs",
  "editor-steps/colour/plugin.test.ts",
  "editor-steps/face-refine/plugin.test.ts",
  "editor-steps/voice/plugin.test.ts",
  ...includedFfmpegE2e,
];

const include = [
  "api/**/*.test.ts",
  "api/**/*.spec.ts",
  "contracts/**/*.test.ts",
  "src/**/*.test.ts",
  "src/**/*.test.tsx",
  "scripts/**/*.test.mjs",
  "editor-steps/**/*.test.ts",
];

export default defineConfig({
  root: templateRoot,
  resolve: {
    alias: {
      "@": path.resolve(templateRoot, "src"),
      "@contracts": path.resolve(templateRoot, "contracts"),
      "@assets": path.resolve(templateRoot, "attached_assets"),
    },
  },
  test: {
    environment: "node",
    // a Mac running the suite is usually also running the apps people use: leave it half its cores (Linux and CI keep all)
    maxWorkers: process.platform === "darwin" ? "50%" : undefined,
    globalSetup: "./vitest.tmp.ts",
    setupFiles: ["./vitest.server-work.ts", "./vitest.shared-disk.ts"],
    // No free-disk reserve in tests: the test machine's temp disk may be a small one that other runs fill (a /tmp in
    // memory), and the 20 GB default then refused every file saved to the Media Library. The reserve's own tests
    // (api/library/routes.test.ts) set it themselves. No cut model (api/library/cuts.ts): a test machine with a graphics
    // card would fetch it, and the readings tests pin are cutsOf's. No proxy floor (api/work/cache.ts roomFor): a test's
    // scratch disk is small; api/work/computer-proxies.test.ts sets one where it tests it.
    env: { LIBRARY_DISK_RESERVE_GB: "0", CT_PROXY_FLOOR: "0", CT_CUT_MODEL: "0", CT_PICTURE_MODEL: "0" },
    // a server's background loops can still log or load a file while a test file's worker closes; that is no failure
    // of any test (a different file each run), so only that error is let through, every other one still fails the run
    onUnhandledError: (e) => (e.name === "EnvironmentTeardownError" ? false : undefined),
    projects: [
      {
        extends: true,
        // CI shares a small machine across every file at once: 15 s there before a test counts as hung, 5 s here
        test: {
          name: "unit",
          include,
          exclude: [...configDefaults.exclude, ...ffmpegFiles, ...excludedE2e, "editor-steps/adobe-enhance/**"],
          testTimeout: process.env.CI ? 15_000 : 5_000,
        }, // its own config (its README)
      },
      {
        extends: true,
        // hooks too: several make their clips with ffmpeg in beforeAll. In CI a test here gets a second try: on its
        // small shared machine these were the tests that timed out with nothing wrong (45 of them in 83 red runs)
        test: { name: "ffmpeg", include: ffmpegFiles, maxWorkers: 4, testTimeout: 30_000, hookTimeout: 30_000, retry: process.env.CI ? 1 : 0, sequence: { groupOrder: 1 } },
      },
    ],
  },
  esbuild: { jsx: "automatic" },
});
