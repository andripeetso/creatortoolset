import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import { CARDS_DRAW_KIND, type CardAudioSignal, type CardsDraw } from "../../../contracts/devices";
import type { Timeline } from "../../../contracts/editor";
import { animatorCardsDraw, animatorUploadMode, isAnimatorVersion, saveAnimatorCard } from "../../animator-store";
import { libraryDb } from "../../library/db";
import { wordsFor } from "../revise";
import { timelineWords, type TimelineWord } from "../rhythm";
import { readDraft, readStep } from "../store";
import { cardWindow, placeAt } from "./place";
import {
  cardAudioFile,
  cardClipFile,
  cardFile,
  cardScriptFile,
  MAX_CARD_SECONDS,
  MIN_CARD_SECONDS,
  normalizeCardCues,
  readCards,
  scriptFile,
  STILLS,
  writeCardCues,
  type CardCue,
  type CardsState,
  type PlannedCard,
} from "./state";

/**
 * The server's side of a `cards-draw` step (contracts/devices.ts): what the Mac that holds the step is to draw, and
 * what it sends back. Both ask for the step by its job id and answer only the device that claimed it and still holds
 * it, so a draw taken back takes nothing more. What a Mac sends lands beside the cards as the draw that is out; the
 * card step takes it up when the draw ends (step.ts).
 */

/** A clip is a few megabytes for short cards, up to ~200 MB for a full 300 s visualizer/motion graphic. */
const CLIP_MAX = 200 * 1024 * 1024;
const STILL_MAX = 5 * 1024 * 1024;
const CARD_WORDS_MAX = 200;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);

/** Whether a draw failed because a card exceeded its Mac rendering time limit (CardJobs.swift `cardFailure`). */
export const scriptTimedOut = (why: string | null | undefined) => /\bCard \d+ of \d+ took longer than \d+ seconds to draw\./.test(why ?? "");

/**
 * Whether a draw failed because the script threw or timed out on a card: the Mac's sentence says so in its own words
 * (CardJobs.swift `cardFailure`). Drawn again unchanged, the same script throws or times out the same way, so the card
 * step asks the AI to fix or simplify it instead of retrying 3x.
 */
export const scriptThrew = (why: string | null | undefined) => /\bCard \d+ of \d+ has a script that failed \(/.test(why ?? "") || scriptTimedOut(why);

/** Whether an older Mac app rejected a >30 s card sheet (CardJobs.swift old maxSeconds = 30). */
export const macRejectedLongCard = (why: string | null | undefined) => /a card's length must be up to \d+ seconds/i.test(why ?? "");

/** The cards-draw step this device holds, as its raw version_id; null when it holds no such step. */
function heldVersion(device: string, job: number): string | null {
  const row = libraryDb().prepare("SELECT version_id FROM edit_jobs WHERE id = ? AND device = ? AND state = 'running' AND kind = ?").get(job, device, CARDS_DRAW_KIND) as
    | { version_id: string }
    | undefined;
  return row?.version_id ?? null;
}

/** The cards-draw step this device holds, as its edit and version; null when it holds no such step. */
function held(device: string, job: number): { editId: string; variant: string } | null {
  const vid = heldVersion(device, job);
  if (!vid || isAnimatorVersion(vid)) return null;
  const cut = vid.indexOf(":");
  return { editId: vid.slice(0, cut), variant: vid.slice(cut + 1) };
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/** Spoken words overlapping [startS, endS] on the timeline, shifted relative to the card's start (0..cardSeconds). */
function cardWordsIn(allWords: TimelineWord[], startS: number, endS: number, cardSeconds: number): { w: string; at: number; end: number }[] {
  if (!allWords.length || !(endS > startS)) return [];
  const out: { w: string; at: number; end: number }[] = [];
  for (const word of allWords) {
    if (word.end <= startS) continue;
    if (word.at >= endS) break;
    const at = Math.max(0, round3(word.at - startS));
    const end = Math.min(cardSeconds, round3(word.end - startS));
    if (end > at) {
      out.push({ w: word.w, at, end });
      if (out.length >= CARD_WORDS_MAX) break;
    }
  }
  return out;
}

/** Synchronously reads a card's precomputed audio envelope sidecar (`cards/<variant>/audio/<id>.json`), or undefined. */
function readCardAudio(editId: string, variant: string, cardId: string): CardAudioSignal | undefined {
  const file = cardAudioFile(editId, variant, cardId);
  if (!file) return undefined;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<CardAudioSignal> | null;
    if (
      raw &&
      Array.isArray(raw.rms) &&
      raw.rms.length > 0 &&
      Array.isArray(raw.bass) &&
      Array.isArray(raw.beats) &&
      typeof raw.fps === "number" &&
      Number.isFinite(raw.fps) &&
      raw.fps > 0
    ) {
      return { rms: raw.rms, bass: raw.bass, beats: raw.beats, fps: raw.fps };
    }
  } catch {
    /* missing or unreadable audio sidecar */
  }
  return undefined;
}

const CUE_REF_RE = /(?:\.cue\b|\bcue\s*\()/;
const BARE_CUE_CALL_RE = /(?:^|[^\w.$])cue\s*\(/;
const CUE_DEFINED_RE = /(?:function\s+cue\b|(?:const|let|var)\s+cue\b|(?:globalThis|window|self)\.cue\s*=)/;
const BARE_CUE_GUARD = 'if (typeof globalThis.cue !== "function") globalThis.cue = function(){};\n';
const CUES_UPLOAD_MAX = 512 * 1024;
const CUE_EXTRACT_TIMEOUT_MS = 150;
const CUE_EXTRACT_MAX_SAMPLES = 300;
const CUE_RECORD_CAP = 2000;

/**
 * Prepends a 1-line no-op `globalThis.cue` guard when a script calls bare `cue(...)` without defining it,
 * so older Mac apps without native cue bootstrap never throw `ReferenceError` while newer runners keep their recorder.
 */
function guardBareCue(script: string): string {
  if (!script || !BARE_CUE_CALL_RE.test(script) || CUE_DEFINED_RE.test(script)) return script;
  const strict = /^(\s*["']use strict["'];?\s*\n?)/.exec(script);
  if (strict) return `${strict[1]}${BARE_CUE_GUARD}${script.slice(strict[1].length)}`;
  return `${BARE_CUE_GUARD}${script}`;
}

export interface ExtractCuesCardInput {
  id: string;
  text?: string;
  line?: string;
  seconds: number;
  width?: number;
  height?: number;
  fps?: number;
  words?: { w: string; at: number; end: number }[];
  audio?: CardAudioSignal;
  mode?: string;
  note?: string;
}

/**
 * Fast (<200ms), deterministic server-side fallback cue extraction for older Macs that do not upload `.cues.json`.
 * Executes `script` inside an isolated `node:vm` context with a minimal `#stage` DOM + 2D canvas stub and a
 * `card.cue` / `globalThis.cue` recorder across sampled timestamps (`t = 0`, `t = 0.01`, and frame intervals).
 * Always wrapped in `try/catch` so it never throws or fails a card upload.
 */
export function extractScriptCues(
  script: string,
  card: ExtractCuesCardInput,
  opts?: { timeoutMs?: number },
): CardCue[] {
  if (!script || !CUE_REF_RE.test(script)) return [];
  const seconds = Math.min(MAX_CARD_SECONDS, Math.max(MIN_CARD_SECONDS, Number.isFinite(card.seconds) ? card.seconds : 1));
  const width = card.width && card.width > 0 ? card.width : 1080;
  const height = card.height && card.height > 0 ? card.height : 1920;
  const fps = Math.max(1, Math.min(60, Math.round(card.fps || 30)));
  const timeoutMs = Math.max(10, Math.min(190, opts?.timeoutMs ?? CUE_EXTRACT_TIMEOUT_MS));
  const deadline = Date.now() + timeoutMs;
  const recorded: CardCue[] = [];

  try {
    const noop = () => {};
    const makeStyle = () =>
      new Proxy(
        {
          cssText: "",
          setProperty: noop,
          removeProperty: noop,
          getPropertyValue: () => "",
        } as Record<string, unknown>,
        {
          get(target, prop) {
            if (prop in target) return target[prop as string];
            return "";
          },
          set(target, prop, value) {
            target[prop as string] = value;
            return true;
          },
        },
      );

    const makeCtx2d = (canvasEl: unknown) =>
      new Proxy(
        {
          canvas: canvasEl,
          fillStyle: "#000",
          strokeStyle: "#000",
          lineWidth: 1,
          globalAlpha: 1,
          font: "16px sans-serif",
          textAlign: "left",
          textBaseline: "alphabetic",
          measureText: (txt: unknown) => ({ width: String(txt ?? "").length * 10 }),
          createLinearGradient: () => ({ addColorStop: noop }),
          createRadialGradient: () => ({ addColorStop: noop }),
          createConicGradient: () => ({ addColorStop: noop }),
          createPattern: () => ({}),
          getImageData: (_x: number, _y: number, w = 1, h = 1) => ({
            width: Math.max(1, Math.min(64, Math.round(w))),
            height: Math.max(1, Math.min(64, Math.round(h))),
            data: new Uint8ClampedArray(Math.max(4, Math.min(64 * 64 * 4, Math.round(w) * Math.round(h) * 4))),
          }),
          createImageData: (w = 1, h = 1) => ({
            width: Math.max(1, Math.min(64, Math.round(w))),
            height: Math.max(1, Math.min(64, Math.round(h))),
            data: new Uint8ClampedArray(Math.max(4, Math.min(64 * 64 * 4, Math.round(w) * Math.round(h) * 4))),
          }),
          getLineDash: () => [],
          getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
        } as Record<string, unknown>,
        {
          get(target, prop) {
            if (prop in target) return target[prop as string];
            return noop;
          },
          set(target, prop, value) {
            target[prop as string] = value;
            return true;
          },
        },
      );

    const makeEl = (tag: string, id = ""): Record<string, unknown> => {
      const children: unknown[] = [];
      const attrs: Record<string, string> = {};
      const el: Record<string, unknown> = {
        tagName: tag.toUpperCase(),
        nodeName: tag.toUpperCase(),
        id,
        className: "",
        innerHTML: "",
        textContent: "",
        innerText: "",
        width,
        height,
        clientWidth: width,
        clientHeight: height,
        offsetWidth: width,
        offsetHeight: height,
        style: makeStyle(),
        dataset: {},
        children,
        childNodes: children,
        classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
        setAttribute: (k: string, v: unknown) => {
          attrs[k] = String(v);
        },
        getAttribute: (k: string) => attrs[k] ?? null,
        removeAttribute: (k: string) => {
          delete attrs[k];
        },
        appendChild: (c: unknown) => {
          children.push(c);
          return c;
        },
        append: (...cs: unknown[]) => {
          children.push(...cs);
        },
        insertBefore: (c: unknown) => {
          children.push(c);
          return c;
        },
        removeChild: (c: unknown) => c,
        remove: noop,
        replaceChildren: (...cs: unknown[]) => {
          children.length = 0;
          children.push(...cs);
        },
        cloneNode: () => makeEl(tag),
        querySelector: () => makeEl("div"),
        querySelectorAll: () => [],
        getElementsByTagName: () => [],
        getElementsByClassName: () => [],
        addEventListener: noop,
        removeEventListener: noop,
        getBoundingClientRect: () => ({ x: 0, y: 0, left: 0, top: 0, right: width, bottom: height, width, height }),
        getTotalLength: () => 100,
        getPointAtLength: () => ({ x: 0, y: 0 }),
      };
      const ctx2d = makeCtx2d(el);
      el.getContext = () => ctx2d;
      return el;
    };

    const stage = makeEl("div", "stage");
    const documentStub = {
      getElementById: (id: string) => (id === "stage" ? stage : makeEl("div", id)),
      querySelector: (sel: string) => (sel === "#stage" ? stage : makeEl("div")),
      querySelectorAll: () => [],
      createElement: (tag: string) => makeEl(tag),
      createElementNS: (_ns: string, tag: string) => makeEl(tag),
      createTextNode: (t: unknown) => ({ textContent: String(t ?? "") }),
      head: makeEl("head"),
      body: makeEl("body"),
      documentElement: makeEl("html"),
    };

    const cueFn = (at: unknown, kind: unknown, label?: unknown) => {
      if (recorded.length >= CUE_RECORD_CAP) return;
      if (typeof at !== "number" || !Number.isFinite(at)) return;
      if (typeof kind !== "string" || !kind.trim()) return;
      recorded.push({
        at,
        kind,
        ...(typeof label === "string" && label.trim() ? { label } : {}),
      });
    };

    const cardObj = {
      id: card.id,
      text: card.text ?? "",
      line: card.line ?? "",
      seconds,
      width,
      height,
      fps,
      words: card.words ?? [],
      ...(card.audio ? { audio: card.audio } : {}),
      ...(card.mode ? { mode: card.mode } : {}),
      ...(card.note ? { note: card.note } : {}),
      cue: cueFn,
    };

    const totalFrames = Math.max(1, Math.round(seconds * fps));
    const step = Math.max(1, Math.ceil(totalFrames / CUE_EXTRACT_MAX_SAMPLES));
    const timeSet = new Set<number>([0]);
    if (seconds >= 0.01) timeSet.add(0.01);
    for (let f = 0; f < totalFrames; f += step) {
      timeSet.add(f / fps);
    }
    timeSet.add(Math.max(0, (totalFrames - 1) / fps));
    const times = [...timeSet].filter((t) => t <= seconds + 1e-9).sort((a, b) => a - b);

    class StubPath2D {
      moveTo() {}
      lineTo() {}
      arc() {}
      arcTo() {}
      rect() {}
      roundRect() {}
      ellipse() {}
      bezierCurveTo() {}
      quadraticCurveTo() {}
      closePath() {}
      addPath() {}
    }

    const sandbox: Record<string, unknown> = {
      document: documentStub,
      cue: cueFn,
      devicePixelRatio: 1,
      innerWidth: width,
      innerHeight: height,
      performance: { now: () => 0 },
      Path2D: StubPath2D,
      getComputedStyle: () => makeStyle(),
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: noop,
      console: { log: noop, warn: noop, error: noop, info: noop, debug: noop },
      __ctCard: cardObj,
      __ctTimes: times,
      __ctDeadline: deadline,
      __ctNow: () => Date.now(),
    };
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;

    const ctx = vm.createContext(sandbox);
    const compileTimeout = Math.max(5, deadline - Date.now());
    new vm.Script(script, { filename: "card-cues.js" }).runInContext(ctx, { timeout: compileTimeout });

    const runTimeout = Math.max(5, deadline - Date.now());
    if (runTimeout > 0) {
      new vm.Script(
        `(function(){
          var fn = typeof kitFrame === "function" ? kitFrame : (typeof globalThis.kitFrame === "function" ? globalThis.kitFrame : null);
          if (!fn) return;
          for (var i = 0; i < __ctTimes.length; i++) {
            if (__ctNow() >= __ctDeadline) break;
            try { fn(__ctTimes[i], __ctCard); } catch (_) {}
          }
        })();`,
        { filename: "card-cues-harness.js" },
      ).runInContext(ctx, { timeout: runTimeout });
    }
  } catch {
    /* fallback extraction must never throw */
  }

  return normalizeCardCues(recorded, seconds);
}

/** Builds a `CardsDraw` payload for the pending cards of an edit version (shared by Mac `cardsDraw` and server fallback). */
export function buildCardsDraw(editId: string, variant: string, st: CardsState, tlOverride?: Timeline): CardsDraw | null {
  const todo = (st.cards?.filter((c) => !st.kept?.includes(c.id))) || [];
  if (!todo.length || !st.width || !st.height || !st.fps) return null;
  let script = "";
  try {
    script = readFileSync(scriptFile(editId, variant), "utf8");
  } catch {
    /* missing shared script is allowed when every pending card has its own per-card script */
  }
  const hasShared = script.trim().length > 0;
  const tl = tlOverride ?? readDraft(editId, variant)?.timeline;
  const allWords = tl ? timelineWords(tl, wordsFor(tl)) : [];
  const planLines = tl && todo.some((c) => !c.at) ? (readStep(editId, "plan")?.plans.find((p) => p.name === variant)?.lines ?? []) : [];
  const windowOf = (c: PlannedCard): { from: number; to: number } | null => {
    if (!tl) return null;
    if (c.at) return placeAt(tl, c.at, c.anchor);
    const line = planLines.find((l) => l.take.first === c.first && l.take.last === c.last)?.line;
    const w = line ? cardWindow(tl, line, c.whole) : null;
    return w ? { from: w.rec / tl.fps, to: (w.rec + w.len) / tl.fps } : null;
  };
  const cards: CardsDraw["cards"] = [];
  for (const c of todo) {
    let cardScript: string | undefined;
    if (c.customScript === true) {
      const sf = cardScriptFile(editId, variant, c.id);
      if (sf) {
        try {
          const text = readFileSync(sf, "utf8");
          if (text.trim().length > 0) cardScript = guardBareCue(text);
        } catch {
          /* missing per-card script */
        }
      }
      if (!cardScript) return null;
    } else if (!hasShared) {
      return null;
    }
    const cardSeconds = Math.min(MAX_CARD_SECONDS, Math.max(MIN_CARD_SECONDS, c.seconds));
    const win = windowOf(c);
    const words = win ? cardWordsIn(allWords, win.from, win.to, cardSeconds) : [];
    const audio = readCardAudio(editId, variant, c.id);
    cards.push({
      id: c.id,
      seconds: cardSeconds,
      ...(c.mode === "overlay" ? { transparent: true } : {}),
      ...(cardScript ? { script: cardScript } : {}),
      content: {
        id: c.id,
        text: c.text,
        line: c.line ?? "",
        seconds: cardSeconds,
        width: st.width,
        height: st.height,
        fps: st.fps,
        words,
        ...(audio ? { audio } : {}),
        ...(c.mode ? { mode: c.mode } : {}),
        ...(c.note ? { note: c.note } : {}),
      },
    });
  }
  return {
    width: st.width,
    height: st.height,
    fps: st.fps,
    script: guardBareCue(script),
    cards,
  };
}

/** GET …/job/:id/cards: the shared/per-card scripts and the cards to draw. */
export function cardsDraw(device: string, job: number): CardsDraw | null {
  const vid = heldVersion(device, job);
  if (isAnimatorVersion(vid)) return animatorCardsDraw(vid!);
  const at = held(device, job);
  const st = at && readCards(at.editId, at.variant);
  if (!at || !st) return null;
  return buildCardsDraw(at.editId, at.variant, st);
}

/** Validates clip + 3 PNG still uploads shared by Editor cards and standalone Animator jobs. */
async function parseCardUpload(clip: unknown, stills: unknown, overlay: boolean): Promise<{ film: Buffer; pictures: Buffer[] } | string> {
  const three = [stills].flat();
  if (!(clip instanceof File) || three.length !== STILLS.length || !three.every((s): s is File => s instanceof File)) return "Send clip, and still three times";
  if (!clip.size || clip.size > CLIP_MAX || three.some((s) => !s.size || s.size > STILL_MAX)) return "A file is empty or too big";
  const film = Buffer.from(await clip.arrayBuffer());
  const pictures = await Promise.all(three.map(async (s) => Buffer.from(await s.arrayBuffer())));
  if (overlay) {
    if (!film.subarray(0, 4).equals(WEBM)) return "clip is not a webm";
  } else {
    if (film.subarray(4, 8).toString("latin1") !== "ftyp") return "clip is not an mp4";
  }
  if (!pictures.every((p) => p.subarray(0, 4).equals(PNG))) return "A still is not a PNG";
  return { film, pictures };
}

/**
 * POST …/job/:id/cards/:cardId: one card's clip and its three stills (first, middle, last), plus optional cues.
 * The id must be a card of the plan: it names the files, and nothing else of the request does. A card sent again
 * (a draw tried again draws every card again) replaces the one before.
 * Returns what is wrong, or null when it was kept; "Not found" when the device holds no such step or card.
 */
export async function saveCard(
  device: string,
  job: number,
  cardId: string,
  clip: unknown,
  stills: unknown,
  cues?: unknown,
): Promise<string | null> {
  const vid = heldVersion(device, job);
  if (isAnimatorVersion(vid)) {
    const mode = animatorUploadMode(vid!, cardId);
    if (!mode) return "Not found";
    const parsed = await parseCardUpload(clip, stills, mode === "overlay");
    if (typeof parsed === "string") return parsed;
    return saveAnimatorCard(vid!, mode, parsed.film, parsed.pictures);
  }
  const at = held(device, job);
  const st = at && readCards(at.editId, at.variant);
  const card = st?.cards?.find((c) => c.id === cardId);
  if (!at || !st || !card) return "Not found";
  const parsed = await parseCardUpload(clip, stills, card.mode === "overlay");
  if (typeof parsed === "string") return parsed;
  const file = cardClipFile(at.editId, at.variant, card, true)!;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, parsed.film);
  for (const [k, s] of STILLS.entries()) await writeFile(cardFile(at.editId, at.variant, card.id, s, true)!, parsed.pictures[k]!);

  // Persist optional cues into staging `draw/` (promoted atomically by `takeDraw`), or run deterministic VM fallback for older Macs (never fails upload)
  try {
    const maxSeconds = Math.min(MAX_CARD_SECONDS, Math.max(MIN_CARD_SECONDS, card.seconds));
    if (cues !== undefined && cues !== null && cues !== "") {
      let rawCues: unknown = cues;
      if (cues instanceof File) {
        if (cues.size > 0 && cues.size <= CUES_UPLOAD_MAX) {
          rawCues = JSON.parse(await cues.text());
        } else {
          rawCues = [];
        }
      } else if (typeof cues === "string") {
        rawCues = JSON.parse(cues);
      }
      await writeCardCues(at.editId, at.variant, card.id, rawCues, maxSeconds, true);
    } else {
      let script = "";
      try {
        const sf = card.customScript === true ? cardScriptFile(at.editId, at.variant, card.id) : scriptFile(at.editId, at.variant);
        if (sf) script = readFileSync(sf, "utf8");
      } catch {
        /* missing script */
      }
      if (script && CUE_REF_RE.test(script)) {
        const tl = readDraft(at.editId, at.variant)?.timeline;
        const allWords = tl ? timelineWords(tl, wordsFor(tl)) : [];
        let win: { from: number; to: number } | null = null;
        if (tl) {
          if (card.at) {
            win = placeAt(tl, card.at, card.anchor);
          } else {
            const planLines = readStep(at.editId, "plan")?.plans.find((p) => p.name === at.variant)?.lines ?? [];
            const line = planLines.find((l) => l.take.first === card.first && l.take.last === card.last)?.line;
            const w = line ? cardWindow(tl, line, card.whole) : null;
            win = w ? { from: w.rec / tl.fps, to: (w.rec + w.len) / tl.fps } : null;
          }
        }
        const words = win ? cardWordsIn(allWords, win.from, win.to, maxSeconds) : [];
        const extracted = extractScriptCues(script, {
          id: card.id,
          text: card.text,
          line: card.line ?? "",
          seconds: maxSeconds,
          width: st.width ?? 1080,
          height: st.height ?? 1920,
          fps: st.fps ?? 30,
          words,
          mode: card.mode,
          note: card.note,
          audio: readCardAudio(at.editId, at.variant, card.id),
        });
        await writeCardCues(at.editId, at.variant, card.id, extracted, maxSeconds, true);
      } else {
        await writeCardCues(at.editId, at.variant, card.id, [], maxSeconds, true);
      }
    }
  } catch {
    /* cue capture/fallback must never fail card upload */
  }
  return null;
}
