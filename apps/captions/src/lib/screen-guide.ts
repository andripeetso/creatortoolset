import { ALL_FORMATS, BlobSource, Input, UrlSource, VideoSampleSink } from "mediabunny";
import { drawFrame, drags, keptParts, pointerPath, type ScreenEvents, type ScreenLook } from "./screen-recording";
import { audibleWords, cameraFor, timing } from "./screen-edit";
import { inSpan } from "./screen-motion";
import { clock } from "./screen-timeline";
import type { ScreenSource } from "./screen-source";

export function guideSteps(events: ScreenEvents, look: ScreenLook, duration: number) {
  const kept = keptParts(look, duration);
  const { outAt } = timing(kept, look.speeds);
  const hidden = new Set(look.hiddenKeys);
  const words = look.captions ? audibleWords(events, look) : undefined;
  const steps: { t: number; title: string; description: string; shot: number; at: number }[] = [];
  // Clip both the screenshot delay and narration at every transition to a hidden desktop.
  const visible = kept.flatMap(({ start, end }) => {
    const spans = [];
    let from: number | null = cameraFor(look, start)?.layout === "only" ? null : start;
    for (const scene of look.scenes ?? []) {
      if (scene.t <= start || scene.t >= end) continue;
      if (scene.camera.layout === "only") {
        if (from !== null) spans.push({ start: from, end: scene.t });
        from = null;
      } else from ??= scene.t;
    }
    if (from !== null) spans.push({ start: from, end });
    return spans;
  });
  for (const part of visible) {
    const inside = (t: number) => part.start <= t && t < part.end;
    const clicks = inSpan(events.clicks, part).filter(([, x, y]) => x >= 0 && x <= 1 && y >= 0 && y <= 1);
    const releases = inSpan(events.releases ?? [], part);
    const ends = new Map(drags(clicks, releases));
    const ups = new Map(releases.map((p) => [p[0], p]));
    const presses = clicks.map(([t, x, y], i) => {
      const prev = clicks[i - 1];
      const twice = prev && t - prev[0] < 0.4 && Math.hypot(x - prev[1], y - prev[2]) < 0.012;
      const up = ups.get(ends.get(t) ?? -1);
      const drag = up && Math.hypot(up[1] - x, up[2] - y) > 0.03;
      const title = events.rightClicks?.some((p) => p[0] === t)
        ? "Right-click the marked control"
        : drag ? "Drag from the marked point" : twice ? "Double-click the marked control" : "Click the marked control";
      return { t, title };
    });
    const actions = [
      ...presses,
      ...(events.keys ?? []).flatMap((k, i) =>
        !k.typing && look.keyboard !== "off" && !hidden.has(i) && inside(k.t) ? [{ t: k.t, title: "Press " + k.label }] : [],
      ),
      ...(look.markers ?? events.markers ?? []).filter(inside).map((t) => ({ t, title: "Check the result" })),
    ].sort((a, b) => a.t - b.t);
    for (const [i, action] of actions.entries()) {
      if (action.title === "Click the marked control" && actions[i + 1]?.title === "Double-click the marked control") continue;
      const { t, title } = action;
      const end = Math.min(part.end, actions[i + 1]?.t ?? Infinity, t + 4);
      const description =
        words
          ?.filter((w) => w.start >= t && w.start < end && w.end <= part.end)
          .map((w) => w.text)
          .join(" ") ?? "";
      steps.push({ t, title, description, at: outAt(t), shot: Math.min(t + 0.115, (t + end) / 2) });
    }
  }
  return steps;
}

const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Standalone illustrated instructions. Capture from the same masked compositor as the edited movie.
 * Never put typing, original video URLs or project identifiers in the file. */
export async function makeScreenGuide(
  source: ScreenSource,
  events: ScreenEvents,
  look: ScreenLook,
  duration: number,
  signal: AbortSignal,
  progress: (part: number) => void,
) {
  const steps = guideSteps(events, look, duration);
  if (!steps.length) throw new Error("Add a marker or click in a section where the screen is visible.");
  const input = new Input({ source: source.file ? new BlobSource(source.file) : new UrlSource(source.url), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error("Could not open the screen video");
    const sink = new VideoSampleSink(track);
    const canvas = document.createElement("canvas"),
      ctx = canvas.getContext("2d")!;
    const path = pointerPath(events);
    const style: ScreenLook = {
      ...look,
      shape: "source",
      fill: false,
      zooms: [],
      keyboard: "off",
      captions: false,
      clickRings: true,
      pointerHidden: false,
      inputLabels: true,
      ending: "natural",
      motionBlur: 0,
    };
    const pages: string[] = [];
    for (const [i, step] of steps.entries()) {
      signal.throwIfAborted();
      const sample = await sink.getSample(step.shot);
      if (!sample) throw new Error("Could not read a guide frame");
      try {
        const image = sample.toCanvasImageSource();
        const bitmap = await createImageBitmap(image);
        try {
          canvas.width = Math.min(1440, bitmap.width);
          canvas.height = Math.round((canvas.width * bitmap.height) / bitmap.width);
          drawFrame(ctx, bitmap, bitmap.width, bitmap.height, step.shot, style, path, events.clicks, null, { pointer: { events } });
          const shot = canvas.toDataURL("image/jpeg", 0.85);
          pages.push(
            `<section><small>STEP ${i + 1} · ${clock(step.at, true)}</small><h2>${escape(step.title)}</h2><p>${escape(step.description)}</p><img alt="Step ${i + 1}" src="${shot}"></section>`,
          );
        } finally {
          bitmap.close();
        }
      } finally {
        sample.close();
      }
      progress((i + 1) / steps.length);
    }
    const name = escape(source.name);
    return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${name}</title><style>body{font:16px/1.5 system-ui;color:#1a1923;max-width:880px;margin:auto;padding:4%}section{border-top:1px solid #ddd;padding:30px 0;break-inside:avoid}small{font-weight:650;color:#6742ca;letter-spacing:.06em}h2{margin:.25em 0}img{display:block;width:100%;border-radius:12px}</style><h1>${name}</h1>${pages.join("")}</html>`;
  } finally {
    input.dispose();
  }
}
