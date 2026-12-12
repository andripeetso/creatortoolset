import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, BrowserContext, Page } from "playwright-chromium";

// Build first. SETUP_E2E=1 CT_SCRATCH_DIR=<external scratch> CHROME_PATH=<chromium> vitest run api/setup-ui.e2e.test.ts
// Exercise the real bundled server, persistence, media pipeline and a simulated Mac account bridge.
const enabled = process.env.SETUP_E2E === "1";
const secret = randomUUID();
let dir = "", baseURL = "";
let app: ChildProcess | undefined;
let browser: Browser, context: BrowserContext;
let page: Page;
// A playable but unchanged source is also an export failure. Check the length,
// a visible edit and audible samples on clips that have sound.
function checkOutput(source: string, out: string, sound: boolean, at = 1) {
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
  expect(after.filter((p, i) => Math.abs(p - before[i]) > 60).length).toBeGreaterThan(80);
  if (sound) {
    const audio = execFileSync("ffmpeg", ["-v", "error", "-i", out, "-vn", "-ac", "1", "-ar", "8000", "-f", "u8", "-"]);
    expect(audio.some((v) => Math.abs(v - 128) > 2)).toBe(true);
  }
}
const button = (name: string) => page.getByRole("button", { name, exact: true });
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

  it("edits the bundled sample, saves a playable file with sound, then resumes the same project", async () => {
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

  it("orders two clips and opens one manual edit without a provider", async () => {
    await go("/?setup=start");
    const second = path.join(dir, "second.mp4");
    execFileSync("ffmpeg", ["-loglevel", "error", "-i", "public/Dawn.mp4", "-t", "3", "-vf", "scale=270:480,pad=854:480:292:0", "-c:v", "libx264", "-c:a", "copy", second]);
    await page.getByLabel("Video files").setInputFiles(["public/Dawn.mp4", second]);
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
    expect(data.timeline.tracks.V1.items).toHaveLength(2);
    expect(data.timeline.tracks.A1.items).toHaveLength(2);
    expect(data.timeline.tracks.V1.items[0].len).toBeLessThan(data.timeline.tracks.V1.items[1].len);
    await go("/");
    await button("Continue your edit").click();
    await page.waitForURL("**/editor/" + first.task.id + "/v1?first=1");
  }, 40_000);

  it("creates a writing project without requiring AI", async () => {
    await go("/?setup=start");
    await button("Start another way").click();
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

  it.skipIf(!process.env.SPOKEN_CLIP)("edits a spoken clip while keeping the original playable", async () => {
    await go("/?setup=start");
    await page.getByLabel("Video files").setInputFiles(process.env.SPOKEN_CLIP!);
    await button("Play").click().catch(async (error) => {
      throw new Error((await page.locator("body").innerText()).slice(-900), { cause: error });
    });
    await button("Pause").waitFor();
    await button("Play from first caption").click({ timeout: 120_000 });
    await button("Check the words").click();
    const line = page.getByLabel("Caption 1", { exact: true });
    expect(await line.inputValue()).toMatch(/today/i);
    await line.fill("Today we are making");
    await line.press("Enter");
    await button("Export MP4").click();
    const pending = page.waitForEvent("download", { timeout: 60_000 });
    await button("Export on this computer").click();
    const out = path.join(dir, "speech.mp4");
    await (await pending).saveAs(out);
    checkOutput(process.env.SPOKEN_CLIP!, out, true);
    await go("/");
    await button("Continue your video").click();
    await button("Check the words").click();
    expect(await line.inputValue()).toBe("Today we are making");
  }, 190_000);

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
    await page.getByRole("button", { name: /Try a sample/ }).click();
    await saving;
    await page.keyboard.press("Escape");
    release();
    await page.waitForURL(baseURL + "/");
    await page.unrouteAll({ behavior: "wait" });
    await newVideo.waitFor();
    expect((await current()).task).toEqual(before.task);
    expect(page.url()).toBe(baseURL + "/");
  }, 30_000);

  it("returns from social setup to the same idea search without a second checklist", async () => {
    await go("/?setup=start");
    await button("Start another way").click();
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
    let arrived = false;
    const uploads = "**/api/library/*/assets?*phone=mine*";
    await page.route(uploads, async (r) => {
      const clip = { kind: "video", state: "ready", width: 540 };
      const earlier = { ...clip, id: "old", versionId: "old", title: "Earlier upload", addedAt: 10 };
      const next = { ...clip, id: "new", versionId: "new", title: "Latest upload", addedAt: 11 };
      await r.fulfill({ json: { items: arrived ? [next, earlier] : [earlier] } });
    });
    await button("From my phone").click();
    await page.getByText("Earlier upload").first().waitFor();
    expect(await page.getByText("Just uploaded").count()).toBe(0);
    arrived = true;
    await page.getByRole("dialog").getByRole("button", { name: "Refresh", exact: true }).first().click();
    await page.getByText("Just uploaded").first().waitFor();
    expect(await page.getByText("Latest upload").first().locator("..").textContent()).toContain("Just uploaded");
    await page.unroute(uploads);
    await button("Choose another source").waitFor();
    expect((await current()).task.kind).toBe("connect");
    await page.getByRole("dialog").getByRole("button", { name: "Done", exact: true }).click();
    await button("From my phone").click();
    await button("Choose another source").click();
    await page.getByLabel("Video files").waitFor({ state: "attached" });
  }, 30_000);

  it("protects preference changes from a second window with a stale copy", async () => {
    const url = "/api/work-prefs";
    const start = await context.request.get(url);
    const headers = { "If-Match": start.headers().etag };
    expect((await context.request.put(url, { headers, data: { job: "write" } })).ok()).toBe(true);
    expect((await context.request.put(url, { headers, data: { job: "edit" } })).status()).toBe(412);
    expect((await (await context.request.get(url)).json()).job).toBe("write");
  });

  it("keeps a signed-in plain browser view-only", async () => {
    const plain = await browser.newContext({ baseURL });
    await logIn(plain);
    const viewer = await plain.newPage();
    await viewer.goto("/?setup=start");
    await viewer.getByText("Media Library").first().waitFor({ timeout: 10_000 });
    expect(await viewer.getByRole("dialog").count()).toBe(0);
    expect(await viewer.getByLabel("Video files").count()).toBe(0);
    expect((await plain.request.put("/api/setup", { data: { done: false } })).status()).toBe(403);
    await plain.close();
  }, 15_000);
});
