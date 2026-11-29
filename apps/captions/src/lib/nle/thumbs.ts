// Small pictures of a video file at whole seconds, for the clips on the editor's timeline: one seek at a time across the
// page (after the player's own work), each picture kept for the page's life. One hidden <video> at a time, let go when
// another file's turn comes and when nothing is left to draw: an open one goes on loading its file, and one per file
// (30 camera files on a timeline) kept loading under Play until the Mac app's file serving and the page froze. While
// the timeline plays or is scrubbed none is open and none is made (waveform.ts whenIdle): the viewer's own <video>
// reads the same files then.

import { onHold, whenIdle } from "@/lib/waveform";

const HEIGHT = 44;
const kept = new Map<string, Promise<ImageBitmap | null>>();
let open: { url: string; el: HTMLVideoElement } | null = null;
type Job = { url: string; sec: number; height: number; done: (b: ImageBitmap | null) => void };
const jobs: Job[] = [];
let running = false;
// files that didn't load in this run: their other pictures give up at once instead of waiting on each tile
const dead = new Set<string>();

const shut = () => {
  open?.el.removeAttribute("src");
  open?.el.load();
  open = null;
};

const ready = (el: HTMLVideoElement, ev: "loadeddata" | "seeked", ms: number) =>
  new Promise<"ok" | "fail" | "held">((res) => {
    if (ev === "loadeddata" && el.readyState >= 2) return res("ok");
    if (whenIdle()) return res("held");
    const done = (r: "ok" | "fail" | "held") => {
      el.removeEventListener(ev, yes);
      el.removeEventListener("error", no);
      clearTimeout(timer);
      offHold();
      res(r);
    };
    const yes = () => done("ok");
    const no = () => done("fail");
    const offHold = onHold(() => done("held"));
    const timer = setTimeout(no, ms);
    el.addEventListener(ev, yes);
    el.addEventListener("error", no);
  });

async function draw({ url, sec, height }: Job): Promise<{ img: ImageBitmap | null; held?: true }> {
  if (dead.has(url)) return { img: null };
  if (open?.url !== url) {
    shut();
    open = { url, el: Object.assign(document.createElement("video"), { muted: true, playsInline: true, preload: "auto", src: url }) };
    const r = await ready(open.el, "loadeddata", 5000);
    if (r === "held") return (shut(), { img: null, held: true });
    if (r !== "ok") return (dead.add(url), shut(), { img: null });
  }
  const el = open.el;
  if (el.error) return { img: null };
  const target = Number.isFinite(el.duration) && el.duration > 0 ? Math.min(sec, Math.max(0, el.duration - 0.05)) : sec;
  if (Math.abs(el.currentTime - target) > 0.001 || el.seeking) {
    el.currentTime = target;
    const r = await ready(el, "seeked", 3000);
    if (r === "held") return (shut(), { img: null, held: true });
    if (r !== "ok") return { img: null };
  }
  if (!el.videoWidth) return { img: null };
  return { img: await createImageBitmap(el, { resizeHeight: height, resizeQuality: height > HEIGHT ? "medium" : "low" }).catch(() => null) };
}

async function pump() {
  if (running) return;
  running = true;
  while (jobs.length) {
    const idle = whenIdle();
    if (idle) {
      shut();
      await idle;
    }
    // the open file's pictures first: a file opens once per run, not again for every clip that cuts back to it
    const [job] = jobs.splice(Math.max(0, jobs.findIndex((j) => j.url === open?.url)), 1);
    const res = await draw(job).catch(() => ({ img: null }));
    if ("held" in res && res.held) {
      jobs.unshift(job);
      continue;
    }
    job.done(res.img);
  }
  shut();
  dead.clear();   // a file that comes online later gets its pictures on the next run
  running = false;
}

/** The picture of `url` at second `sec`, `height` px tall (null when the file won't play here). */
export function thumbAt(url: string, sec: number, height = HEIGHT): Promise<ImageBitmap | null> {
  const key = `${url}@${sec}@${height}`;
  let got = kept.get(key);
  if (!got) {
    got = new Promise((done) => jobs.push({ url, sec, height, done }));
    kept.set(key, got);
    // only real pictures are kept: a file that didn't load (a share still waking) is asked again on its next draw
    void got.then((b) => b || kept.delete(key));
    // after the caller's own work, one seek at a time across the page
    void Promise.resolve().then(pump);
  }
  return got;
}
