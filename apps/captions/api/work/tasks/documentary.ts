import { execFile } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createWriteStream, existsSync } from "node:fs";
import { copyFile, link, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { ffmpegCommand, ffprobeCommand } from "../../ffmpeg-runtime";
import { freeBytes, sha256File, shortOfReserve } from "../../lib/uploads";
import { pinnedFetch, publicUrl } from "../../lib/workshop/source-files";
import { isThisMachine } from "../../lib/devices";
import { libraryDb } from "../../library/db";
import {
  SOURCE_TASK,
  activeSource,
  fileAcquisition,
  homePath,
  target,
  type Candidate,
  type SourceRequest,
  type SourceResult,
} from "../../library/source-jobs";
import { quickPrint } from "../files";
import { keep, taskKind, TaskWaits, type TaskCtx } from "../tasks";
import { inspectFrame } from "./review";
import { THIS_COMPUTER } from "../../../contracts/storage";
import { serverKind, env } from "../../lib/env";

const exec = promisify(execFile);
const watch = (id: string) => "https://www.youtube.com/watch?v=" + id;
const bin = () => ["/opt/homebrew/bin/yt-dlp", "/usr/local/bin/yt-dlp"].find((f) => existsSync(f)) ?? "yt-dlp";
const command = async (ctx: TaskCtx, cmd: string, args: string[]) => {
  try {
    const { stdout } = await exec(cmd, args, { cwd: ctx.dir, signal: ctx.signal, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" });
    return stdout;
  } catch (e) {
    const problem = e as { code?: string; stderr?: string };
    if (problem.code === "ENOENT") throw new Error("Install " + path.basename(cmd) + " on the selected computer");
    throw new Error((problem.stderr || "Could not read the source").replace(/https?:\/\/\S+/g, "[source]").slice(-600));
  }
};
const ytdlp = (ctx: TaskCtx, args: string[]) =>
  command(ctx, bin(), ["--ignore-config", "--no-update", "--no-cache-dir", "--no-progress", "--no-warnings", ...args]);
const ff = (ctx: TaskCtx, args: string[]) => command(ctx, ffmpegCommand(), ["-v", "error", "-nostdin", "-y", ...args]);
async function archiveJson(url: string, ctx: TaskCtx) {
  const response = await fetch(url, { signal: ctx.signal });
  if (!response.ok) throw new Error("Archive unavailable (" + response.status + ")");
  return response.json();
}
export async function discover(r: SourceRequest, ctx: TaskCtx): Promise<Candidate[]> {
  const q = r.query?.trim();
  if (!q) throw new Error("Give search terms, an archive identifier or a video URL");
  if (r.provider === "archive") {
    const url = new URL("https://archive.org/advancedsearch.php");
    url.searchParams.set("q", "(" + q + ") AND mediatype:" + (r.format === "image" ? "image" : r.format === "audio" ? "audio" : "movies"));
    for (const key of ["identifier", "creator", "title", "publicdate", "licenseurl"]) url.searchParams.append("fl[]", key);
    url.searchParams.set("output", "json");
    const { response } = (await archiveJson(url.href, ctx)) as { response: { docs: Record<string, string>[] } };
    return response.docs.map((x) => ({
      title: x.title!,
      origin: {
        id: "archive:" + x.identifier,
        provider: r.provider,
        kind: "archive",
        url: "https://archive.org/details/" + x.identifier,
        creator: String(x.creator ?? ""),
        published: x.publicdate,
        terms: x.licenseurl,
      },
    }));
  }
  const channel = r.channel?.replace(/^@/, "");
  if (channel && !/^[\w.-]+$/.test(channel)) throw new Error("Give the channel handle");
  const direct = /^(?:https?:\/\/)?(?:www\.)?(?:youtu\.be\/|youtube\.com\/watch\?v=)([\w-]{11})/.exec(q);
  const search = direct
    ? watch(direct[1]!)
    : channel
      ? "https://www.youtube.com/@" + channel + "/search?query=" + encodeURIComponent(q)
      : "ytsearch30:" + q;
  const lines = await ytdlp(ctx, ["--flat-playlist", "--playlist-end", "30", "--dump-json", "--", search]);
  return lines
    .trim()
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      const x = JSON.parse(line);
      if (!/^[\w-]{11}$/.test(x.id)) return [];
      return [
        {
          title: x.title,
          duration: x.duration,
          origin: {
            id: "youtube:" + x.id,
            url: watch(x.id),
            creator: x.uploader ?? x.channel,
            provider: "youtube",
            kind: "unknown" as const,
            published: x.upload_date,
          },
        },
      ];
    });
}

async function capture(r: SourceRequest, ctx: TaskCtx, out: string) {
  const url = r.origin!.url!;
  await publicUrl(url);
  if (!r.passage?.trim()) throw new Error("Give the exact passage to verify");
  const { chromium } = await import("playwright-chromium");
  const executablePath = ["/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(existsSync);
  const browser = await chromium.launch({ executablePath, headless: true });
  const stop = () => void browser.close();
  ctx.signal.addEventListener("abort", stop, { once: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, serviceWorkers: "block" });
    await page.route("**/*", async (route) => {
      const url = route.request().url();
      if (url.startsWith("data:") || (await publicUrl(url).catch(() => false))) await route.continue();
      else await route.abort();
    });
    const response = await page.goto(url, { waitUntil: "domcontentloaded" });
    if (!response?.ok()) throw new Error("Page unavailable. Try a verified archive or an attributed quotation");
    const loc = r.selector ? page.locator(r.selector) : page.getByText(r.passage, { exact: false });
    await loc.first().waitFor({ state: "visible", timeout: 8000 });
    const target = loc.first();
    const text = (await target.innerText()).replace(/\s+/g, " ");
    if (!text.includes(r.passage.replace(/\s+/g, " "))) throw new Error("Passage missing from this page");
    const pos = await target.evaluate((el) => {
      const b = el.getBoundingClientRect();
      const win = el.ownerDocument.defaultView!;
      return Math.min(
        el.ownerDocument.documentElement.scrollHeight - win.innerHeight,
        Math.max(0, b.y + win.scrollY + b.height / 2 - win.innerHeight / 2),
      );
    });
    const [before = 1, move = 1, after = 3] = r.holds ?? [];
    const steps = Math.max(1, Math.round(move * 15)),
      scroll: number[] = [];
    const list = [];
    for (let i = 0; i <= steps; i++) {
      ctx.signal.throwIfAborted();
      const y = Math.round((pos * (1 - Math.cos((Math.PI * i) / steps))) / 2);
      scroll.push(
        await target.evaluate((el, y) => {
          const win = el.ownerDocument.defaultView!;
          win.scrollTo({ top: y, behavior: "instant" });
          return win.scrollY;
        }, y),
      );
      await page.screenshot({ path: path.join(ctx.dir, i + ".jpg"), type: "jpeg", quality: 95, animations: "disabled" });
      list.push("file '" + i + ".jpg'", "duration " + (i === 0 ? before : i === steps ? after : move / steps));
    }
    const readable = await target.evaluate((el) => {
      const win = el.ownerDocument.defaultView!;
      const b = el.getBoundingClientRect(),
        top = el.ownerDocument.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
      return (
        b.top >= 0 && b.bottom <= win.innerHeight && b.width > 0 && parseFloat(win.getComputedStyle(el).fontSize) >= 14 && !!top && el.contains(top)
      );
    });
    if (!readable) throw new Error("Passage obscured or not legible. Choose a smaller passage or an archived copy");
    await writeFile(path.join(ctx.dir, "scroll.txt"), [...list, "file '" + steps + ".jpg'"].join("\n"));
    await ff(ctx, ["-f", "concat", "-i", "scroll.txt", "-vf", "fps=30,format=yuv420p", "-c:v", "libx264", out]);
    return { at: new Date().toISOString(), text: r.passage, scroll };
  } finally {
    ctx.signal.removeEventListener("abort", stop);
    await browser.close();
  }
}

async function transfer(r: SourceRequest, ctx: TaskCtx, out: string, res: SourceResult) {
  const start = Math.max(0, r.start - r.handles),
    end = r.end + r.handles;
  const origin = r.origin!;
  res.actual = start;
  if (r.provider === "page") {
    res.capture = await capture(r, ctx, out);
    res.actual = 0;
    return;
  }
  let input: string;
  if (r.provider === "youtube") {
    const id = origin.id.split(":")[1]!;
    if (!/^[\w-]{11}$/.test(id)) throw new Error("Choose a video search result");
    const args = [
      "--no-playlist",
      "--force-overwrites",
      ...(!existsSync("/usr/bin/ffmpeg") && path.isAbsolute(ffmpegCommand()) ? ["--ffmpeg-location", ffmpegCommand()] : []),
      "-f",
      r.format === "audio" ? "ba/b" : "b[ext=mp4]/b/bv*+ba",
      "--print",
      "after_move:%(.{id,upload_date,uploader,license,filepath})j",
      "-o",
      "input.%(ext)s",
    ];
    const lines = await ytdlp(ctx, [
      ...args,
      ...(r.full ? [] : ["--download-sections", "*" + start + "-" + end, "--force-keyframes-at-cuts"]),
      "--",
      watch(id),
    ]);
    const x = JSON.parse(lines.trim().split("\n").at(-1)!);
    input = path.resolve(ctx.dir, x.filepath);
    if (path.dirname(input) !== ctx.dir || x.id !== id) throw new Error("Unexpected download");
    res.credit = { creator: x.uploader, published: x.upload_date, terms: x.license };
    res.fallback = !!r.full;
  } else if (r.provider === "archive") {
    const id = origin.id.slice(8);
    if (!origin.id.startsWith("archive:")) throw new Error("Choose an archive result");
    if (!/^[\w.-]+$/.test(id)) throw new Error("Choose an archive item");
    const meta = (await archiveJson("https://archive.org/metadata/" + id, ctx)) as { files: { name: string }[]; metadata: Record<string, string> };
    const file = meta.files.find((f) =>
      r.file
        ? f.name === r.file
        : r.format === "audio"
          ? /\.(mp3|ogg|flac|wav|m4a)$/i.test(f.name)
          : r.format === "image" && !r.start
            ? /\.(jpg|png)$/i.test(f.name)
            : /\.mp4$/i.test(f.name),
    );
    if (!file) throw new Error("No playable file on this archive item");
    input = "https://archive.org/download/" + id + "/" + file.name.split("/").map(encodeURIComponent).join("/");
    res.credit = { creator: String(meta.metadata.creator ?? ""), terms: meta.metadata.licenseurl, published: meta.metadata.publicdate };
  } else {
    if (r.provider !== "image" || r.format !== "image") throw new Error("Choose a supported source");
    input = path.join(ctx.dir, "still");
    let link = origin.url!;
    const seen = new Set<string>();
    for (;;) {
      const { url, addresses } = await publicUrl(link);
      if (seen.has(url.href)) throw new Error("Image link redirects back to itself");
      seen.add(url.href);
      const response = await pinnedFetch(url, { headers: { Accept: "image/*" }, signal: ctx.signal }, addresses);
      const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
      if (location) {
        link = new URL(location, url).href;
        continue;
      }
      if (!response.ok || !response.body || !response.headers.get("content-type")?.startsWith("image/")) throw new Error("No picture at this link");
      await pipeline(Readable.fromWeb(response.body), createWriteStream(input), { signal: ctx.signal });
      break;
    }
  }
  const clip = r.format !== "image",
    audio = r.format === "audio";
  const seek = r.provider === "youtube" && !r.full ? 0 : start;
  await ff(ctx, [
    "-protocol_whitelist",
    r.provider === "archive" ? "https,tls,tcp,http" : "file,pipe",
    ...(clip || seek > 0 ? ["-ss", String(seek)] : []),
    "-i",
    input,
    ...(clip
      ? [
          "-t",
          String(end - start),
          ...(audio ? ["-vn"] : ["-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p", "-c:v", "libx264"]),
          "-c:a",
          "aac",
        ]
      : ["-frames:v", "1"]),
    out,
  ]);
}

export async function sourceWork(r: SourceRequest, ctx: TaskCtx) {
  if (r.mode === "search") return { result: { candidates: await discover(r, ctx) } };
  const dest = r.mode === "acquire" ? ((await ctx.call("target", null)) as { dir: string; root: string } | null) : null;
  if (r.mode === "acquire" && (!dest || !existsSync(homePath(dest.root)))) throw new TaskWaits("Connect the selected Media folder");
  const ext = r.format === "image" ? ".jpg" : r.format === "audio" ? ".m4a" : ".mp4";
  const final = dest ? path.join(homePath(dest.dir), r.ref + ext) : undefined;
  let file = path.join(ctx.dir, "take" + ext);
  const res: SourceResult = { actual: Math.max(0, r.start - r.handles) };
  const estimate = Math.ceil((r.end - r.start + 2 * r.handles) * 4000000);
  for (const where of [ctx.dir, ...(dest ? [homePath(dest.root)] : [])])
    if (shortOfReserve(await freeBytes(where), estimate)) throw new TaskWaits("Free space on the selected drive");
  if (final && existsSync(final)) {
    file = final;
    Object.assign(res, JSON.parse(await readFile(final + ".origin", "utf8")));
  } else {
    ctx.beat("Downloading source");
    await transfer(r, ctx, file, res);
  }
  ctx.beat("Checking streams and source frames");
  const info = JSON.parse(await command(ctx, ffprobeCommand(), ["-v", "error", "-show_streams", "-show_format", "-of", "json", file]));
  const v = info.streams.find((s: { codec_type: string }) => s.codec_type === "video");
  const a = info.streams.find((s: { codec_type: string }) => s.codec_type === "audio");
  const duration = Number(v?.duration ?? a?.duration ?? info.format.duration ?? 0);
  res.sync = a && v ? Math.abs(Number(a.start_time ?? 0) - Number(v.start_time ?? 0)) : 0;
  if ((r.format === "audio" ? !a : !v) || res.sync > 0.1 || !Number.isFinite(res.sync)) throw new Error("Missing stream or audio out of sync");
  const base = r.start - res.actual!;
  if (r.format !== "image" && (!Number.isFinite(duration) || duration + 0.001 < r.end - res.actual!))
    throw new Error("Only " + (duration - base).toFixed(3) + " seconds of the requested range are available");
  res.duration = duration;
  const times =
    r.format === "image"
      ? [0]
      : r.format === "audio"
        ? []
        : Array.from({ length: 9 }, (_, i) => base + (i * Math.max(0, r.end - r.start - 0.08)) / 8);
  const files: string[] = [];
  res.requested = times.map((t) => t + res.actual!);
  res.inspected = [];
  for (const t of times) {
    const name = "sample" + files.length + ".jpg";
    const { jpeg, at } = await inspectFrame(file, { atS: t, still: r.format === "image", signal: ctx.signal });
    await writeFile(path.join(ctx.dir, name), jpeg);
    files.push(name);
    res.inspected.push(at + res.actual!);
  }
  if (final && dest) {
    const digest = await sha256File(file),
      quick = await quickPrint(file);
    if (!quick || (res.media && res.media.sha256 !== digest)) throw new Error("The acquired file changed");
    const [n, den] = String(v?.avg_frame_rate ?? "0/1")
      .split("/")
      .map(Number);
    const fps = n && den ? n / den : 0;
    res.media = {
      fps,
      name: path.basename(final),
      path: final,
      quick,
      sha256: digest,
      size: (await stat(file)).size,
      duration,
      width: v?.width,
      height: v?.height,
      hasAudio: !!a,
      mediaKind: r.format,
      frames: [],
    };
    if (file !== final) {
      const selected = (await ctx.call("target", null)) as { dir: string; root: string } | null;
      if (!selected || selected.dir !== dest.dir || selected.root !== dest.root) throw new Error("Destination changed during transfer");
      const dir = path.dirname(final);
      await mkdir(dir, { recursive: true });
      if (!(await realpath(dir)).startsWith((await realpath(homePath(dest.root))) + path.sep)) throw new Error("Destination changed");
      const temp = path.join(dir, "." + r.ref + ".partial");
      try {
        await copyFile(file, temp);
        if ((await sha256File(temp)) !== digest) throw new Error("Incomplete copy");
        await writeFile(final + ".origin", JSON.stringify(res));
        ctx.signal.throwIfAborted();
        await link(temp, final);
      } finally {
        await rm(temp, { force: true });
      }
    }
  }
  return { result: res, files };
}
export const samplesDir = (ref: string) => path.join(env.dataDir, "editor", "source-inspections", ref);
taskKind<SourceRequest, SourceResult>(SOURCE_TASK, {
  can: (d, t) => d.id === t.input.computer,
  canRunOnServer: (t) => isThisMachine(t.input.computer) || (t.input.computer === THIS_COMPUTER && serverKind() === "mac"),
  calls: { target: async (t) => (activeSource(t.input) ? target(t.actor, t.input).catch(() => null) : null) },
  run: sourceWork,
  async apply(t, res, files) {
    const r = t.input;
    if (!activeSource(r)) return;
    for (const [k, f] of Object.entries(files)) if (/^sample\d+\.jpg$/.test(k)) await keep(f, path.join(samplesDir(r.ref), k));
    if (!activeSource(r)) return;
    const d = libraryDb();
    if (res.candidates)
      res.candidates = res.candidates.filter(
        (x) => !d.prepare("SELECT 1 FROM source_blocks WHERE library_id=? AND origin=?").get(r.lib, x.origin.id),
      );
    d.prepare("UPDATE source_jobs SET result=?,error=NULL WHERE ref=?").run(JSON.stringify(res), r.ref);
    if (res.media)
      try {
        await fileAcquisition(t.actor, r, res);
      } catch (e) {
        d.prepare("UPDATE source_jobs SET error=? WHERE ref=?").run(String(e), r.ref);
      }
  },
});
