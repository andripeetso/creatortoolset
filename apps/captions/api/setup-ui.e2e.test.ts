import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, BrowserContext, Page } from "playwright-chromium";

// Build first. SETUP_E2E=1 CT_SCRATCH_DIR=<external scratch> CHROME_PATH=<chromium> vitest run api/setup-ui.e2e.test.ts
// Exercise the real bundled server, persistence, media pipeline and a simulated Mac account bridge.
const enabled = process.env.SETUP_E2E === "1";
const media = process.env.SETUP_MEDIA_DIR;
let results: string | undefined;
const secret = randomUUID();
let dir = "", baseURL = "";
let app: ChildProcess | undefined;
let browser: Browser, context: BrowserContext;
let page: Page;
// A playable but unchanged source is also an export failure. Check the length,
// a visible edit and audible samples on clips that have sound.
function checkOutput(source: string, out: string, sound: boolean, at = 1) {
  if (results) copyFileSync(out, path.join(results, path.basename(out)));
  const duration = (file: string) => Number(execFileSync("ffprobe", [
    "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file,
  ], { encoding: "utf8" }));
  expect(Math.abs(duration(out) - duration(source))).toBeLessThan(0.25);
  execFileSync("ffmpeg", ["-v", "error", "-xerror", "-i", out, "-f", "null", "-"]);
  const pixels = (file: string) => execFileSync("ffmpeg", [
    "-v", "error", "-ss", String(at), "-i", file, "-an", "-vf", "scale=270:480,format=gray", "-frames:v", "1", "-f", "rawvideo", "-",
  ]);
  const before = pixels(source);
  const after = pixels(out);
  expect(after.length).toBe(270 * 480);
  expect(before.length).toBe(after.length);
  // A title or caption should change a small region. Turning or cropping the
  // whole image would also pass a one-sided "different pixels" assertion.
  const changed = after.filter((p, i) => Math.abs(p - before[i]) > 60).length;
  expect(changed).toBeGreaterThan(80);
  expect(changed).toBeLessThan(after.length * 0.20);
  if (sound) {
    const audio = execFileSync("ffmpeg", ["-v", "error", "-i", out, "-vn", "-ac", "1", "-ar", "8000", "-f", "u8", "-"]);
    expect(audio.some((v) => Math.abs(v - 128) > 2)).toBe(true);
  }
}
// Focusing a line seeks the player to the exact start of that line. Sample two
// frames inside it, since the literal one-second mark can be between captions.
async function insideFirstLine() {
  const line = page.getByLabel("Caption 1", { exact: true });
  await line.blur();
  await line.focus();
  const start = await page.locator("video").first().evaluate((v: HTMLVideoElement) => v.currentTime);
  return start + 0.08;
}

const button = (name: string) => page.getByRole("button", { name, exact: true });
// Close the page without beforeunload so only work already persisted survives.
async function reopen(missingVideo = false) {
  await page.close({ runBeforeUnload: false });
  page = await context.newPage();
  page.setDefaultTimeout(12_000);
  page.on("pageerror", (error) => console.error(error.message));
  if (missingVideo) await page.route("**/api/projects/*/clips/*/video*", (r) => r.fulfill({ status: 404 }));
  await go("/");
}
const go = async (url: string) => { await page.goto(url, { waitUntil: "domcontentloaded" }); };
const logIn = async (ctx: BrowserContext) => {
  const login = await ctx.request.post("/api/auth/login", { data: { username: "admin", password: secret } });
  expect(login.ok()).toBe(true);
};
const current = async () => (await (await context.request.get("/api/setup")).json()).first;

beforeAll(async () => {
  if (!enabled) return;
  const scratch = process.env.CT_SCRATCH_DIR;
  if (!scratch) throw new Error("Set CT_SCRATCH_DIR on the external drive.");
  dir = mkdtempSync(path.join(scratch, "video-"));
  if (media) {
    results = mkdtempSync(path.join(scratch, "first-video-output-"));
    console.log("Test exports", results);
  }
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = (listener.address() as { port: number }).port;
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  baseURL = "http://127.0.0.1:" + port;
  const env = { ...process.env, TMPDIR: scratch, HOME: dir, XDG_CACHE_HOME: dir, XDG_CONFIG_HOME: dir };
  app = spawn(process.execPath, ["dist/boot.js"], { stdio: ["pipe", "pipe", "pipe"], env: {
    ...env, HOST: "127.0.0.1", PORT: String(port), DATA_DIR: path.join(dir, "data"), CT_SERVER: "mac",
    CT_LOCAL: "1", APP_SECRET: secret, NODE_ENV: "production", PACK_CATALOG_URL: "", CT_EXIT_WITH_PARENT: "1",
  } });
  app.stderr!.resume();
  await new Promise<void>((resolve, reject) => {
    app!.stdout!.on("data", (chunk) => { if (String(chunk).includes("Server running on")) resolve(); });
    app!.once("exit", (code) => reject(new Error("Test server stopped " + code)));
  });
  const { chromium } = await import("playwright-chromium");
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH, env });
  context = await browser.newContext({ baseURL, viewport: { width: 1160, height: 740 }, reducedMotion: "reduce",
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)" });
  await logIn(context);
  const { device } = await (await context.request.post("/api/devices", { data: { name: "Test Mac", version: "0.99.0", machineId: randomUUID() } })).json();
  await context.addInitScript((id) => {
    Object.assign(window, { webkit: { messageHandlers: {
      thisMac: { postMessage: async () => ({ paired: true, aiOn: false, device: id }) },
      account: { postMessage: async () => ({ state: "signedOut", providers: "google,apple,github" }) },
    } } });
    Object.defineProperty(window, "showSaveFilePicker", { value: undefined });
  }, device.id);
  page = await context.newPage();
  page.setDefaultTimeout(12_000);
  page.on("pageerror", (e) => console.error(e.message));
}, 60_000);

afterAll(async () => {
  if (!enabled) return;
  await browser?.close();
  if (app?.exitCode === null) {
    const stopped = once(app, "exit");
    const timer = setTimeout(() => app?.kill("SIGKILL"), 3500);
    app.stdin?.end();
    await stopped;
    clearTimeout(timer);
  }
  if (dir) rmSync(dir, { recursive: true, force: true });
}, 15_000);

describe.skipIf(!enabled).sequential("first video", () => {
  it("offers a way back from failed setup and remembers Explore Home through a failed save", async () => {
    // Sign in again, as someone who has already joined in a browser would do.
    const fresh = await browser.newContext({ baseURL, userAgent: await page.evaluate(() => navigator.userAgent) });
    try {
      await logIn(fresh);
      const viewer = await fresh.newPage();
      viewer.setDefaultTimeout(8_000);
      const workspace = "**/api/workshop/workspace";
      await viewer.route(workspace, (r) => r.fulfill({ status: 503, json: {} }));
      await viewer.goto("/");
      await viewer.getByText("Setup couldn’t load").waitFor();
      await viewer.unroute(workspace);
      await viewer.getByRole("button", { name: "Retry", exact: true }).click();
      await viewer.getByText("Make your first video").waitFor();
      for (const name of ["Write a script", "Find ideas", "Connect your AI"])
        await viewer.getByRole("dialog").getByRole("button", { name, exact: true }).waitFor();
      await viewer.route("**/api/setup", (r) => r.request().method() === "PUT"
        ? r.fulfill({ status: 503, json: {} }) : r.continue());
      const save = () => viewer.waitForResponse((r) => r.url().endsWith("/api/setup") && r.request().method() === "PUT");
      const failed = save();
      await viewer.getByRole("button", { name: "Explore Home" }).click();
      expect((await failed).status()).toBe(503);
      await viewer.getByRole("button", { name: "Make a video", exact: true }).waitFor();
      const retried = save();
      await viewer.reload();
      expect((await retried).status()).toBe(503);
      await viewer.getByRole("button", { name: "Make a video", exact: true }).waitFor();
      expect(await viewer.getByRole("dialog").count()).toBe(0);
      await viewer.getByRole("button", { name: "Connect your AI", exact: true }).click();
      await viewer.getByRole("heading", { name: "Connect your AI" }).waitFor();
    } finally { await fresh.close(); }
  }, 45_000);

  it("checks for a saved dismissal before reopening a cached welcome screen", async () => {
    const fresh = await browser.newContext({ baseURL, userAgent: await page.evaluate(() => navigator.userAgent) });
    try {
      await logIn(fresh);
      const viewer = await fresh.newPage();
      viewer.setDefaultTimeout(8_000);
      await viewer.goto("/");
      await viewer.getByText("Make your first video").waitFor();
      // The server has saved Explore Home in another window. This window still has the old copy.
      const setup = await (await fresh.request.get("/api/setup")).json();
      await viewer.route("**/api/setup", (route) => route.fulfill({ json: {
        ...setup, done: true, tools: ["captions"], first: { ...setup.first, task: { kind: "start" } },
      } }));
      const refreshed = viewer.waitForResponse("**/api/setup");
      await viewer.goto("/");
      await refreshed;
      await viewer.getByRole("button", { name: "Make a video", exact: true }).waitFor();
      expect(viewer.url()).toBe(baseURL + "/");
      expect(await viewer.getByRole("dialog").count()).toBe(0);
      await viewer.unrouteAll({ behavior: "wait" });
    } finally { await fresh.close(); }
  }, 30_000);

  it("leaves a direct project link alone", async () => {
    await go("/captions?view=projects");
    await page.getByText("Caption Studio").first().waitFor();
    expect(await page.getByText("Make your first video").count()).toBe(0);
  }, 30_000);

  it("lets a new user leave during the first import, even without Workshop access", async () => {
    await page.route("**/api/auth/check", async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      await route.fulfill({ response, json: { ...data, user: { ...data.user, role: "user", off: ["workshop", "instagram"] } } });
    });
    await page.route("**/api/workshop/**", (r) => r.fulfill({ status: 403, json: {} }));
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route("**/api/setup", async (r) => {
      if (r.request().method() !== "PUT") return r.continue();
      await held;
      await r.fulfill({ status: 409, json: {} });
    });
    try {
      const auth = page.waitForResponse("**/api/auth/check");
      await go("/");
      await auth;
      await button("Start another way").click();
      expect(await button("Write a script").count()).toBe(0);
      const saving = page.waitForRequest((r) => r.url().endsWith("/api/setup") && r.method() === "PUT");
      await page.getByRole("button", { name: /Try a sample/ }).click();
      expect((await saving).postDataJSON().first).toMatchObject({ workspace: null, pending: true });
      await page.keyboard.press("Escape");
      await page.waitForURL(baseURL + "/");
    } finally {
      release();
      await page.unrouteAll({ behavior: "wait" });
    }
    await page.getByLabel("Video files").waitFor({ state: "detached" });
    await button("Make a video").waitFor();
    expect(page.url()).toBe(baseURL + "/");
    expect((await current()).revision).toBe(0);
  }, 30_000);

  it("edits the bundled sample without a model download, saves it with sound and resumes it", async ({ onTestFinished }) => {
    const external = (url: URL) => /^https?:$/.test(url.protocol) &&
      (url.origin !== baseURL || url.pathname.startsWith("/api/hf/"));
    await page.route(external, (route) => route.abort());
    onTestFinished(() => page.unroute(external));
    await go("/");
    await page.getByText("Make your first video").waitFor();
    await page.getByRole("button", { name: /Try a sample/ }).click();
    await button("Play from first caption").click();
    await button("Highlight").click();
    await button("Compare original").click();
    await button("Show edit").click();
    await button("Check the words").click();
    const line = page.getByLabel("Caption 1", { exact: true });
    await line.fill("Before sunrise.");
    await line.press("Enter");
    await button("Undo").click();
    expect(await line.inputValue()).toContain("Just");
    await line.fill("Before sunrise.");
    await line.press("Enter");
    const first = await current();
    expect(first.task).toMatchObject({ kind: "captions", sample: true });
    await button("Export MP4").click();
    const pending = page.waitForEvent("download", { timeout: 60_000 });
    await button("Export on this computer").click();
    const video = path.join(dir, "out.mp4");
    await (await pending).saveAs(video);
    const inspect = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-of", "json", video], { encoding: "utf8" }));
    expect(inspect.streams).toEqual(expect.arrayContaining([expect.objectContaining({ width: 540, height: 960, codec_name: "h264" }), expect.objectContaining({ codec_type: "audio" })]));
    // Removing “Just” keeps “before” at its original time (1.07 s). Check inside that word.
    checkOutput("public/Dawn.mp4", video, true, 1.5);
    await button("Keep editing").click();
    await page.reload();
    await go("/");
    await button("Continue editing Dawn").click();
    await button("Check the words").click();
    expect(await line.inputValue()).toBe("Before sunrise.");
    expect((await current()).task.id).toBe(first.task.id);
    await button("Play from first caption").click();
    await button("Pause").waitFor();
    const projects = await (await context.request.get("/api/workshop/projects")).json();
    expect(projects).toHaveLength(1);
    const stale = await context.request.put("/api/setup", { data: { first: { ...first, revision: 0, task: null } } });
    expect(stale.status()).toBe(409);
  }, 100_000);

  it("only confirms an export after the Mac has closed the file, and keeps the edit through cancel and retry", async () => {
    await go("/");
    await button("Continue editing Dawn").click();
    await button("Play from first caption").waitFor();
    const streamed = path.join(dir, "streamed.mp4");
    await page.exposeFunction("saveChunk", (data: string) => appendFileSync(streamed, Buffer.from(data, "base64")));
    await page.evaluate(() => {
      const root = document.documentElement.dataset;
      root.macSaveAs = "1";
      root.macExportSave = "1";
      let asks = 0;
      const ops: string[] = [];
      const handlers = (window as any).webkit.messageHandlers;
      handlers.window = { postMessage: (m: string) => {
        if (m.startsWith("record-save-place:")) window.dispatchEvent(new CustomEvent("mac-save-as", { detail: { ok: ++asks > 1 } }));
      }};
      handlers.exportSave = { postMessage: async ({ op, id, data }: { op: string; id?: string; data?: string }) => {
        ops.push(op);
        root.testOps = ops.join(" ");
        if (op === "open") return { id: "save-" + asks };
        if (id !== "save-" + asks) throw new Error("Stale write");
        if (op === "write" && asks === 2) return { error: "No space left" };
        if (op === "write") await (window as any).saveChunk(data);
        return op === "close" ? { path: "Chosen name.mp4" } : { ok: true };
      }};
    });
    await button("Export MP4").click();
    await button("Export on this computer").click();
    await button("Export on this computer").click({ timeout: 30_000 });
    await page.getByText("No space left").waitFor({ timeout: 30_000 });
    expect(await page.getByText("Video saved").count()).toBe(0);
    await button("Retry").click();
    await page.getByText("Chosen name.mp4").waitFor({ timeout: 30_000 });
    expect(await page.locator("html").getAttribute("data-test-ops")).toMatch(/^open write abort open (write )+close$/);
    checkOutput("public/Dawn.mp4", streamed, true, 1.5);
    await button("Keep editing").click();
  }, 110_000);

  it("offers a title for a video without a sound track", async () => {
    const video = path.join(dir, "silent.mp4");
    execFileSync("ffmpeg", ["-loglevel", "error", "-i", "public/Dawn.mp4", "-an", "-c:v", "copy", video]);
    await go("/?setup=start");
    await page.getByLabel("Video files").setInputFiles(video);
    await page.getByText("This video has no audio track.").waitFor();
    await button("Add a title").click();
    await page.locator("textarea:focus").fill("Daybreak");
    await page.getByText("Full clip", { exact: false }).first().click();
    expect(await button("Export MP4").isEnabled()).toBe(true);
    await button("Export MP4").click();
    await button("Cancel").click();
    expect(await button("Export MP4").isEnabled()).toBe(true);
    await button("Export MP4").click();
    const download = page.waitForEvent("download");
    await button("Export on this computer").click();
    const out = path.join(dir, "titled.mp4");
    await (await download).saveAs(out);
    checkOutput(video, out, false);
    await button("Keep editing").click();
  }, 30_000);

  it("orders three clips, trims and undoes, then reopens and exports a manual edit without a provider", async () => {
    await go("/?setup=start");
    const second = path.join(dir, "second.mp4");
    execFileSync("ffmpeg", ["-loglevel", "error", "-i", "public/Dawn.mp4", "-t", "3", "-vf", "scale=270:480,pad=854:480:292:0", "-c:v", "libx264", "-c:a", "copy", second]);
    const third = path.join(dir, "third.mp4");
    execFileSync("ffmpeg", ["-loglevel", "error", "-ss", "4", "-i", "public/Dawn.mp4", "-t", "2", "-vf", "scale=480:854,crop=480:480", "-c:v", "libx264", "-c:a", "aac", third]);
    await page.getByLabel("Video files").setInputFiles(["public/Dawn.mp4", second, third]);
    await button("Move up second.mp4").click();
    expect(await page.getByRole("listitem").first().innerText()).toContain("second.mp4");
    await page.getByText(/The whole picture fits/).waitFor();
    expect(await page.getByRole("combobox", { name: "Frame" }).inputValue()).toBe("wide");
    const creating = page.waitForRequest("**/api/editor/empty");
    await button("Open in Editor").click();
    await Promise.race([page.waitForURL(/\/editor\/[^/]+\/v1/), page.getByRole("alert").first().waitFor()]);
    const error = await page.getByRole("alert").allTextContents();
    expect(page.url(), error.join(" ")).toContain("/v1");
    const first = await current();
    expect(first.task).toMatchObject({ kind: "edit", draft: "v1" });
    const retry = await context.request.post("/api/editor/empty", { data: (await creating).postDataJSON() });
    expect(await retry.json()).toMatchObject({ id: first.task.id, draft: first.task.draft });
    await button("Play first cut").click();
    const data = await (await context.request.get("/api/editor/" + first.task.id + "/drafts/v1")).json();
    expect(data.timeline.width).toBeGreaterThan(data.timeline.height);
    expect(data.timeline.tracks.V1.items).toHaveLength(3);
    expect(data.timeline.tracks.A1.items).toHaveLength(3);
    expect(data.timeline.tracks.V1.items[0].len).toBeLessThan(data.timeline.tracks.V1.items[1].len);
    const timeline = "/api/editor/" + first.task.id + "/drafts/v1";
    const missing = await context.request.post("/api/editor/empty", { data: {
      sources: ["absent"], complete: true, sourceNames: ["lost-shot.mp4"],
    } });
    expect(missing.status()).toBe(404);
    expect((await missing.json()).error).toContain("lost-shot.mp4");
    await button("Play first cut").click();
    await button("Trim end here").click();
    const undo = button("Undo");
    expect(await undo.isEnabled()).toBe(true);
    await undo.click();
    expect(await undo.isDisabled()).toBe(true);
    await button("Redo").click();
    const saving = page.waitForResponse((r) => r.url().endsWith(timeline + "/timeline") && r.request().method() === "PUT");
    await button("Export MP4").click();
    expect((await saving).ok()).toBe(true);
    const saved = await (await context.request.get(timeline)).json();
    const items = saved.timeline.tracks.V1.items;
    expect(items[0].len).toBeLessThan(data.timeline.tracks.V1.items[0].len);
    expect(items.map((i: { src: string }) => i.src)).toEqual(data.timeline.tracks.V1.items.map((i: { src: string }) => i.src));
    for (const [i, item] of items.entries()) {
      expect(item.rec).toBe(i ? items[i - 1].rec + items[i - 1].len : 0);
      expect(saved.timeline.tracks.A1.items[i]).toMatchObject({ rec: item.rec, len: item.len });
    }
    await go("/");
    await button("Continue your edit").click();
    await page.waitForURL("**/editor/" + first.task.id + "/v1?first=1");
    const mp4 = page.getByRole("link", { name: "Download MP4", exact: true });
    await mp4.waitFor({ timeout: 90_000 }).catch(async (e) => {
      const edit = await (await context.request.get("/api/editor/" + first.task.id)).json();
      throw new Error(JSON.stringify(edit.jobs).slice(-650) + " " + (await page.locator("body").innerText()).slice(0, 300), { cause: e });
    });
    const pending = page.waitForEvent("download");
    await mp4.click();
    const cut = path.join(dir, "cut.mp4");
    await (await pending).saveAs(cut);
    if (results) copyFileSync(cut, path.join(results, "cut.mp4"));
    const { streams, format } = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", cut], { encoding: "utf8" }));
    expect(streams).toEqual(expect.arrayContaining([expect.objectContaining({ codec_type: "audio" }), expect.objectContaining({ codec_type: "video" })]));
    const last = items.at(-1);
    expect(Math.abs(Number(format.duration) - (last.rec + last.len) / saved.timeline.fps)).toBeLessThan(0.2);
    execFileSync("ffmpeg", ["-v", "error", "-xerror", "-i", cut, "-f", "null", "-"]);
    for (const item of items.slice(1)) {
      const audio = execFileSync("ffmpeg", ["-v", "error", "-ss", String(item.rec / saved.timeline.fps - 0.2), "-i", cut, "-t", "0.4", "-vn", "-ac", "1", "-ar", "8000", "-f", "u8", "-"]);
      expect(audio.some((v) => Math.abs(v - 128) > 2)).toBe(true);
    }
  }, 140_000);

  it("creates a writing project without requiring AI", async () => {
    await go("/?setup=start");
    const creating = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith("/api/workshop/sessions"));
    await button("Write a script").click();
    await page.waitForURL(/\/workshop\/sessions\//);
    const first = await current();
    expect(first.task.kind).toBe("write");
    const retry = await context.request.post("/api/workshop/sessions", { data: (await creating).postDataJSON() });
    expect(await retry.json()).toMatchObject({ id: first.task.id });
    await button("Use this script").waitFor();
    expect(await button("Open setup checklist").count()).toBe(0);
  }, 30_000);

  it.skipIf(!process.env.SPOKEN_CLIP)("can skip a stalled first download and edit immediately", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await reopen();
    // A dedicated worker makes these requests. Route the whole context, including the worker.
    await context.route("**/api/hf/**", async (route) => {
      await held;
      // Terminating the worker can already have closed this request.
      await route.abort().catch((e) => { if (!String(e).includes("already handled")) throw e; });
    });
    try {
      await go("/?setup=start");
      await page.getByText(/one-time download/).waitFor();
      const request = page.waitForRequest("**/api/hf/**");
      await page.getByLabel("Video files").setInputFiles(process.env.SPOKEN_CLIP!);
      await request;
      await page.getByText(/The first download/).waitFor();
      await button("Continue without captions").click();
      await button("Add a title").waitFor();
      await button("All controls").waitFor();
      await page.getByText("Try captions").click();
      await button("Retry").waitFor();
    } finally {
      release();
      await context.unrouteAll({ behavior: "wait" });
    }
  }, 30_000);

  it.skipIf(!process.env.SPOKEN_CLIP)("keeps the original and a title edit usable when the speech model is unavailable", async ({ onTestFinished }) => {
    await reopen();
    await context.route("**/api/hf/**", (r) => r.abort());
    onTestFinished(() => context.unroute("**/api/hf/**"));
    await go("/?setup=start");
    const request = page.waitForRequest("**/api/hf/**");
    await page.getByLabel("Video files").setInputFiles(process.env.SPOKEN_CLIP!);
    await request;
    await page.getByText(/Captioning stopped/).waitFor({ timeout: 30_000 });
    await button("Retry").waitFor();
    await button("Play").click();
    await button("Pause").waitFor();
    await button("Add a title").click();
    await page.locator("textarea:focus").fill("Daybreak");
    await page.getByText("Full clip", { exact: false }).first().click();
    await button("Export MP4").click();
    const download = page.waitForEvent("download", { timeout: 60_000 });
    await button("Export on this computer").click();
    const out = path.join(dir, "title-with-sound.mp4");
    await (await download).saveAs(out);
    checkOutput(process.env.SPOKEN_CLIP!, out, true, 1.2);
    await button("Keep editing").click();
  }, 110_000);

  it.skipIf(!process.env.SPOKEN_CLIP)("edits a spoken clip while keeping the original playable", async () => {
    await go("/?setup=start");
    await page.getByLabel("Video files").setInputFiles(process.env.SPOKEN_CLIP!);
    await button("Play").click().catch(async (error) => {
      throw new Error((await page.locator("body").innerText()).slice(-900), { cause: error });
    });
    await button("Pause").waitFor();
    await button("Play from first caption").click({ timeout: 300_000 });
    await button("Check the words").click();
    const line = page.getByLabel("Caption 1", { exact: true });
    expect(await line.inputValue()).toMatch(/today/i);
    await line.fill("Today we are making");
    await line.press("Enter");
    const at = await insideFirstLine();
    await button("Export MP4").click();
    const pending = page.waitForEvent("download", { timeout: 60_000 });
    await button("Export on this computer").click();
    const out = path.join(dir, "speech.mp4");
    await (await pending).saveAs(out);
    checkOutput(process.env.SPOKEN_CLIP!, out, true, at);
    await go("/");
    await button("Continue your video").click();
    await button("Check the words").click();
    expect(await line.inputValue()).toBe("Today we are making");
  }, 370_000);

  it("remembers Explore Home and respects a close during a delayed save", async () => {
    await go("/?setup=start");
    const before = await current();
    await button("Explore Home").click();
    const newVideo = page.getByRole("link", { name: "New video", exact: true });
    await newVideo.waitFor();
    expect(await current()).toEqual(before);
    await page.reload();
    await newVideo.click();
    let release!: () => void;
    let started!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const saving = new Promise<void>((resolve) => { started = resolve; });
    await page.route("**/api/setup", async (route) => {
      if (route.request().method() === "PUT") { started(); await held; }
      await route.continue();
    });
    try {
      await page.getByRole("button", { name: /Try a sample/ }).click();
      await saving;
      await page.keyboard.press("Escape");
      await page.waitForURL(baseURL + "/");
    } finally {
      release();
      await page.unrouteAll({ behavior: "wait" });
    }
    await newVideo.waitFor();
    expect((await current()).task).toEqual(before.task);
    expect(page.url()).toBe(baseURL + "/");
  }, 30_000);

  it("returns from social setup to the same idea search without a second checklist", async () => {
    await go("/?setup=start");
    await button("Find ideas").click();
    await button("Connect Instagram").click().catch(async (error) => {
      throw new Error(page.url() + " " + (await page.locator("body").innerText()).slice(0, 550), { cause: error });
    });
    await page.getByText("Connect your social accounts", { exact: true }).first().waitFor();
    expect((await current()).task.kind).toBe("ideas");
    await page.getByRole("dialog").getByRole("button", { name: "Done", exact: true }).click();
    await page.waitForURL(/analyzer\?first=1$/);
    await button("Connect Instagram").waitFor();
  }, 30_000);

  it("returns to the phone source from Home and allows switching to a local clip", async () => {
    await go("/?setup=start");
    await button("Start another way").click();
    const list = page.waitForResponse((r) => r.url().includes("/assets?phone=mine"));
    await button("From my phone").click();
    expect((await list).ok()).toBe(true);
    expect(await page.getByText("Just uploaded").count()).toBe(0);
    const store = page.getByRole("link", { name: "Get the iPhone app on the App Store" });
    await store.waitFor();
    expect(await store.getAttribute("href")).toBe("https://creatortoolset.com/iphone");
    const network = button("Turn on Network access");
    await network.waitFor();
    expect(await page.getByText(/scan this code/).count()).toBe(0);
    await page.route("**/api/server/endpoints", (r) => r.fulfill({ json: [{ kind: "lan", httpBaseUrl: "http://tiny-mac.local:43190/" }] }));
    try {
      await network.click();
      await page.getByRole("img", { name: /QR code/ }).waitFor();
      await page.getByText(/Other ways to connect and scan/).waitFor();
    } finally { await page.unroute("**/api/server/endpoints"); }
    // Use a real, isolated phone session and the resumable upload API. No mocked library rows.
    const credential = await page.locator("[data-pairing-link] code").evaluate((el) => {
      const address = new URL(el.textContent!);
      return new URLSearchParams(address.hash.slice(1)).get("token");
    });
    expect(!!credential).toBe(true);
    const phone = await browser.newContext({ baseURL });
    try {
      const token = await phone.request.post("/oauth/token", { form: {
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token: credential!,
        subject_token_type: "urn:creatortoolset:params:oauth:token-type:server-bootstrap",
        requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
        client_device_type: "mobile", client_label: "Test phone",
      } });
      expect(token.status()).toBe(200);
      const headers = { Authorization: "Bearer " + (await token.json()).access_token, "x-ct-origin": "phone" };
      const { libraries } = await (await phone.request.get("/api/library", { headers })).json();
      const pathToClip = path.join(dir, "arrival.mp4");
      execFileSync("ffmpeg", ["-loglevel", "error", "-ss", "1", "-i", "public/Dawn.mp4", "-t", "3", "-c:v", "libx264", "-c:a", "aac", pathToClip]);
      const bytes = readFileSync(pathToClip);
      const start = await phone.request.post("/api/library/" + libraries[0].id + "/uploads", {
        headers, data: { filename: "arrival.mp4", size: bytes.length },
      });
      expect(start.status()).toBe(201);
      const url = "/api/library/uploads/" + (await start.json()).id;
      for (const offset of [0, Math.floor(bytes.length / 2)]) {
        const write = await phone.request.patch(url, {
          headers: { ...headers, "upload-offset": String(offset) },
          data: bytes.subarray(offset, offset ? bytes.length : Math.floor(bytes.length / 2)),
        });
        expect(write.ok(), "Upload part " + offset).toBe(true);
      }
      const finish = await phone.request.post(url + "/finish", { headers });
      expect(finish.ok()).toBe(true);
      const { versionId } = await finish.json();
      await page.getByRole("dialog").getByRole("button", { name: "Refresh", exact: true }).first().click();
      const arrival = page.getByText(/^arrival(\.mp4)?$/).first().locator("..");
      await arrival.getByText("Just uploaded").waitFor();
      await arrival.getByRole("button", { name: "Edit video" }).waitFor();
      expect((await current()).task.kind).toBe("connect");
      await arrival.getByRole("button", { name: "Edit video" }).click();
      await page.waitForURL(/\/editor\/[^/]+\/v1/);
      const edit = (await current()).task;
      const draft = await (await context.request.get("/api/editor/" + edit.id + "/drafts/v1")).json();
      expect(draft.timeline.tracks.V1.items[0].src).toBe(versionId);
    } finally { await phone.close(); }
    await go("/?setup=start");
    await button("Start another way").click();
    await button("From my phone").click();
    await button("Choose another source").waitFor();
    expect((await current()).task.kind).toBe("connect");
    await page.getByRole("dialog").getByRole("button", { name: "Done", exact: true }).click();
    await button("From my phone").click();
    await button("Choose another source").click();
    await page.getByLabel("Video files").waitFor({ state: "attached" });
  }, 30_000);

  it("reopens the same import after losing the shortcut save and reconnects a missing file", async ({ onTestFinished }) => {
    onTestFinished(() => page.unrouteAll({ behavior: "wait" }));
    const video = path.join(dir, "reconnect.mp4");
    execFileSync("ffmpeg", ["-loglevel", "error", "-i", "public/Dawn.mp4", "-t", "3", "-an", "-c:v", "copy", video]);
    await go("/?setup=start");
    let claimed!: () => void;
    const intercepted = new Promise<void>((resolve) => { claimed = resolve; });
    await page.route("**/api/setup", async (r) => {
      if (r.request().method() === "PUT" && r.request().postDataJSON().first?.task?.kind === "captions"
        && !r.request().postDataJSON().first.pending) { await r.abort(); claimed(); return; }
      await r.continue();
    });
    await page.getByLabel("Video files").setInputFiles(video);
    await intercepted;
    expect((await current()).pending).toBe(true);
    await reopen(true);
    // The server saves the recovered shortcut but the reply is lost.
    let lost = false;
    await page.route("**/api/setup", async (r) => {
      if (lost || r.request().method() !== "PUT") return r.continue();
      lost = true;
      expect((await r.fetch()).ok()).toBe(true);
      await r.abort();
    });
    await button("Continue your video").click();
    await page.getByLabel("Find missing files").waitFor({ state: "attached" }).catch(async (error) => {
      throw new Error(page.url() + " " + (await page.locator("body").innerText()).slice(-600) + JSON.stringify(await current()), { cause: error });
    });
    expect(lost).toBe(true);
    const task = (await current()).task;
    await page.getByLabel("Find missing files").setInputFiles("public/Dawn.mp4");
    await page.getByText(/Choose the original reconnect/).waitFor();
    await page.getByLabel("Find missing files").setInputFiles(video);
    await button("Play").click();
    await button("Pause").waitFor();
    expect((await current()).task).toEqual(task);
    await reopen();
    await button("Continue your video").click().catch(async (error) => {
      throw new Error(page.url() + " " + (await page.locator("body").innerText()).slice(0, 500) + JSON.stringify(await current()), { cause: error });
    });
    await button("Add a title").waitFor();
    expect((await current()).task).toEqual(task);
  }, 45_000);

  it.skipIf(!process.env.SPOKEN_CLIP)("restores a stopped transcription and an unfinished export without repeating either", async () => {
    await go("/?setup=start");
    await page.getByLabel("Video files").setInputFiles(process.env.SPOKEN_CLIP!);
    await page.getByText("Style example", { exact: true }).waitFor();
    const first = (await current()).task;
    await reopen();
    await button("Continue your video").click();
    await page.getByText("Captioning was interrupted.").waitFor();
    expect(await page.getByText("Open another project?", { exact: true }).count()).toBe(0);
    await button("Retry").click();
    await button("Play from first caption").waitFor({ timeout: 120_000 });
    await button("Check the words").click();
    const line = page.getByLabel("Caption 1", { exact: true });
    await line.fill("A corrected line");
    await line.press("Enter");
    await button("Export MP4").click();
    await button("Export on this computer").click();
    await page.waitForFunction(() => Object.keys(localStorage).some((k) => k.startsWith("first-video-export:")));
    await reopen();
    await button("Continue your video").click();
    await page.getByText(/last export wasn’t confirmed/).waitFor();
    await button("Check the words").click();
    expect(await page.getByLabel("Caption 1", { exact: true }).inputValue()).toBe("A corrected line");
    expect((await current()).task).toEqual(first);
    const at = await insideFirstLine();
    await button("Export MP4").click();
    const download = page.waitForEvent("download", { timeout: 60_000 });
    await button("Export on this computer").click();
    const out = path.join(dir, "resumed.mp4");
    await (await download).saveAs(out);
    checkOutput(process.env.SPOKEN_CLIP!, out, true, at);
    await button("Keep editing").click();
    await reopen();
    await button("Continue your video").click();
    await button("Play from first caption").waitFor();
    expect(await page.getByText(/last export wasn’t confirmed/).count()).toBe(0);
    expect((await current()).task).toEqual(first);
  }, 200_000);

  it("protects preference changes from a second window with a stale copy", async () => {
    const url = "/api/work-prefs";
    const start = await context.request.get(url);
    const headers = { "If-Match": start.headers().etag };
    expect((await context.request.put(url, { headers, data: { job: "write" } })).ok()).toBe(true);
    expect((await context.request.put(url, { headers, data: { job: "edit" } })).status()).toBe(412);
    expect((await (await context.request.get(url)).json()).job).toBe("write");
  });

  // Separate user-like media checks from the default short onboarding run.
  for (const kind of ["voice", "es", "rotate", "quiet", "tones", "noise", "damaged", "long"]) {
    it.skipIf(!media)("checks the first result on " + kind, async () => {
      const source = path.join(media!, kind + ".mp4");
      await go("/?setup=start");
      const picker = page.getByLabel("Video files");
      await picker.waitFor({ state: "attached" });
      const started = Date.now();
      await picker.setInputFiles(source);
      await button("Play").waitFor({ timeout: 25_000 });
      if (kind === "damaged") {
        await page.getByText(/sound didn’t decode/).waitFor().catch(async (error) => {
          throw new Error((await page.locator("body").innerText()).slice(-550), { cause: error });
        });
        expect(await page.getByText(/has no audio track/).count()).toBe(0);
        await button("Choose another video").click();
        await picker.waitFor({ state: "attached" });
        return;
      }
      await page.waitForFunction(() => Array.from(document.querySelectorAll("video")).some((v) => v.readyState >= 2));
      const frame = Date.now() - started;
      const play = button("Play from first caption");
      const title = button("Add a title");
      await play.or(title).first().waitFor({ timeout: 160_000 });
      const ready = Date.now() - started;
      const speech = ["voice", "es", "rotate"].includes(kind);
      console.log("First result", kind, { frame, ready, captions: await play.isVisible() });
      let at = 1;
      if (speech) {
        expect(await play.isVisible()).toBe(true);
        await button("Check the words").click();
        const transcript = await page.getByLabel(/^Caption \d+$/).evaluateAll((inputs) => inputs.map((i) => (i as HTMLInputElement).value).join(" "));
        expect(transcript).toMatch(kind === "voice" ? /today/i : /hoy|buenos|vídeo|video/i);
        await button("Highlight").click();
        at = await insideFirstLine();
      } else {
        expect(await title.isVisible(), "No invented dialogue in " + kind).toBe(true);
        await title.click();
        await page.locator("textarea:focus").fill("Daybreak");
        await page.getByText("Full clip", { exact: false }).first().click();
      }
      await button("Export MP4").click();
      const download = page.waitForEvent("download", { timeout: 100_000 });
      await button("Export on this computer").click();
      const out = path.join(dir, kind + "-edited.mp4");
      await (await download).saveAs(out);
      console.log("Saved", kind, Date.now() - started);
      checkOutput(source, out, kind !== "quiet", at);
      const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-of", "json", out], { encoding: "utf8" }));
      const video = probe.streams.find((s: { codec_type: string }) => s.codec_type === "video");
      const audio = probe.streams.find((s: { codec_type: string }) => s.codec_type === "audio");
      expect(Math.abs(Number(video.duration) - Number(audio.duration))).toBeLessThan(0.15);
      expect([video.width, video.height]).toEqual(kind === "rotate" ? [640, 360] : ["quiet", "tones", "noise"].includes(kind) ? [540, 960] : [360, 640]);
      await button("Keep editing").click();
    }, 300_000);
  }

  it("keeps Review and Trash separate beside the docked assistant", async () => {
    const review = await context.newPage();
    try {
      await review.setViewportSize({ width: 960, height: 640 });
      await review.goto("/review");
      await review.evaluate(() => document.documentElement.classList.add("mac-app"));
      await review.getByRole("button", { name: /^Open the assistant/ }).click();
      await review.getByRole("button", { name: "Dock to the side" }).click();
      const tool = review.locator("[data-page-title] button");
      const bar = review.locator("[data-titlebar]");
      for (const width of [1040, 1060, 960]) {
        await review.setViewportSize({ width, height: 640 });
        await review.waitForFunction(() => document.querySelector("[data-titlebar]")!.clientWidth === innerWidth - 400);
        expect(await tool.locator("h1").evaluate((h) => h.clientWidth >= h.scrollWidth)).toBe(true);
        expect(await bar.evaluate((header) => {
          const right = header.getBoundingClientRect().right;
          return [...header.querySelectorAll("button, a")].every((control) => {
            const r = control.getBoundingClientRect();
            return !r.width || (r.right <= right && control.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)));
          });
        })).toBe(true);
      }
      await tool.click();
      await review.getByRole("menu").first().waitFor();
      expect(new URL(review.url()).searchParams.has("trash")).toBe(false);
      await review.keyboard.press("Escape");
      await review.getByRole("button", { name: "Float over the page" }).click();
    } finally {
      await review.close();
    }
  }, 25_000);

  it("keeps white Upload text readable for every preset colour", async () => {
    const review = await context.newPage();
    try {
      await review.goto("/review");
      const upload = review.getByRole("button", { name: "Upload", exact: true });
      await upload.waitFor();
      const { PROJECT_COLORS } = await import("./lib/workshop/validate");
      const contrast = () => upload.evaluate((button, tints) => {
        button.style.transition = "none";
        const pixel = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
        const luminance = (colour: string) => {
          pixel.fillStyle = colour;
          pixel.fillRect(0, 0, 1, 1);
          const rgb = pixel.getImageData(0, 0, 1, 1).data;
          return [0.2126, 0.7152, 0.0722].reduce((sum, weight, i) => {
            const c = rgb[i]! / 255;
            return sum + weight * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
          }, 0);
        };
        const results: number[] = [];
        for (const tint of tints) {
          document.documentElement.dataset.tint = tint;
          const style = getComputedStyle(button);
          results.push((luminance(style.color) + 0.05) / (luminance(style.backgroundColor) + 0.05));
        }
        return Math.min(...results);
      }, PROJECT_COLORS);
      expect(await contrast()).toBeGreaterThanOrEqual(4.5);
      await upload.hover();
      expect(await contrast()).toBeGreaterThanOrEqual(4.5);
    } finally {
      await review.close();
    }
  }, 20_000);

  it("keeps the phone Home tiles clear of the header and hides unavailable editing actions", async () => {
    const phone = await browser.newContext({ baseURL, viewport: { width: 320, height: 720 }, isMobile: true, hasTouch: true });
    try {
      await logIn(phone);
      const viewer = await phone.newPage();
      await viewer.goto("/m");
      await viewer.getByText("Media Library", { exact: true }).first().waitFor();
      const fits = await viewer.evaluate(() => {
        const actions = document.querySelector("[data-bar-actions]")!.getBoundingClientRect();
        const tiles = [...document.querySelectorAll(".intro-tile a")];
        return tiles.length > 0 && tiles.every((tile) => {
          const box = tile.closest("section")!.getBoundingClientRect();
          const r = tile.getBoundingClientRect();
          return actions.bottom <= box.top && r.left >= box.left && r.right <= box.right;
        });
      });
      expect(fits).toBe(true);
      await viewer.goto("/analyzer");
      await viewer.getByPlaceholder("Search post descriptions", { exact: false }).waitFor();
      expect(await viewer.locator("textarea").count()).toBe(0);
      await viewer.goto("/workshop");
      await viewer.getByText("Projects", { exact: true }).first().waitFor();
      expect(await viewer.getByRole("button", { name: "Edit", exact: true }).count()).toBe(0);
    } finally {
      await phone.close();
    }
  }, 25_000);

  it("connects the selected tool tab to its panel after a keyboard switch", async () => {
    const viewer = await context.newPage();
    viewer.setDefaultTimeout(5_000);
    try {
      for (const path of ["/design", "/animator", "/editor"]) {
        await viewer.goto(path);
        const tabs = viewer.getByRole("tab");
        await viewer.locator('[role="tab"]').first().waitFor();
        await viewer.keyboard.press("Escape");
        await tabs.first().focus();
        await viewer.keyboard.press("ArrowRight");
        await viewer.waitForFunction(() => document.querySelectorAll('[role="tab"]')[1]?.getAttribute("aria-selected") === "true");
        expect(await tabs.nth(1).evaluate((el) => {
          const panel = document.getElementById(el.getAttribute("aria-controls")!);
          return panel?.getAttribute("aria-labelledby") === el.id && !panel.hidden;
        })).toBe(true);
      }
    } finally {
      await viewer.close();
    }
  }, 30_000);

  it("keeps a signed-in plain browser view-only", async () => {
    const plain = await browser.newContext({ baseURL, userAgent: (await page.evaluate(() => navigator.userAgent)) + " Version/18.0 Safari/605.1.15" });
    await logIn(plain);
    const viewer = await plain.newPage();
    await viewer.goto("/?setup=start");
    await viewer.getByText("Media Library").first().waitFor({ timeout: 10_000 });
    expect(await viewer.getByRole("dialog").count()).toBe(0);
    expect(await viewer.getByLabel("Video files").count()).toBe(0);
    expect(await viewer.getByRole("link", { name: "Open in Creator Toolset" }).getAttribute("href"))
      .toBe("creatortoolset://open?link=" + encodeURIComponent(baseURL + "/"));
    await viewer.getByRole("link", { name: "Download for Mac" }).waitFor();
    expect((await plain.request.put("/api/setup", { data: { done: false } })).status()).toBe(403);
    await plain.close();
  }, 15_000);
});
