import type { Critique, EditPlan, FootageIndex, IndexShot, IndexSource, PlanShot, SongBeats } from "../../contracts/edit-plan";
import { aiFor, completeWithFallback } from "../ai-complete";
import { libraryDb } from "../library/db";
import { whoFor } from "../library/describe";
import { mayHaveAudio, type ProbeSummary } from "../library/media/probe";
import { timelineOf } from "../library/timeline";
import { NeedsKey, wordsOf } from "../library/transcribe";
import { styles } from "./generate";
import { cachedBeats, isJunk, knownShots, logged } from "./index";
import { filmingInfo, lengthOf, noteLines, parsePlans, repairPlan, shotLines, songPromptBlock, sourceSpan, tagOf, timelineLines, workspaceSetup, type RepairContext, type Song } from "./plan";
import { macAway } from "./script";
import type { EditMeta, PlannedVersion } from "./store";
import { styleBlock } from "./styles";

/**
 * Silent one-round pre-Review self-fix for a planned cut (critique.ts). Reconstructs a clean FootageIndex from the
 * local library database (working identically on server and remote Mac computers), prompts the person's AI to fix
 * failed shots and narrative flow issues without reusing failed ranges, and repairs/validates the revised EditPlan.
 */

const LABEL = "Editor fix";

const FIX_SYSTEM = `You repair a planned video edit before it goes to Review, based on a visual and narrative-flow critique.

Fix every failed shot and any narrative flow issue named in the critique:
- Keep good shots intact with {"keep": n} (shot number n of the current plan) unless reordering or trimming improves narrative flow.
- Replace shots that need replacement with clean, non-overlapping footage from the available catalog. NEVER reuse any source range marked DO NOT REUSE.
- Drop shots flagged "drop" (omit them) and reorder shots when "reorder" or the narrative flow note calls for it.
- Follow filming chronology (filmed offsets / timeline order) unless the brief sets another order.
- Stay near the target length (or the current cut's length when none is given).
- Preserve kind, w, h, fps, and lead from the current plan.

Answer with JSON only:
{"plans":[{"kind":"...","lead":"sources","shots":[{"keep":1},{"src":"S1","in":4.0,"dur":1.5,"sound":"full","why":"a few words"},{"keep":3}]}]}`;

const hasPicture = (s: IndexSource) => s.w > 0 && s.shots.length > 0;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Whether [a, b] overlaps any banned range by more than 50 ms. */
const overlapsAny = (a: number, b: number, ranges: Array<[number, number]>): boolean =>
  ranges.some(([ra, rb]) => Math.min(b, rb) - Math.max(a, ra) > 0.05);

/** Structural signature of a plan so an identical (no-op) fix is detected and skipped. */
const planSignature = (p: EditPlan): string =>
  JSON.stringify({
    shots: p.shots.map((s) => ({
      at: s.at,
      dur: s.dur,
      src: s.src,
      speed: s.speed ?? 1,
      ramp: s.ramp,
      fx: s.fx,
      enter: s.enter,
      frame: s.frame,
      scale: s.scale,
      split: s.split,
      sound: s.sound,
    })),
    texts: p.texts,
  });

/** Reconstructs a FootageIndex (and cached song beats when song-led) purely from libraryDb() + local caches. */
async function buildFixIndex(edit: EditMeta, saved: PlannedVersion): Promise<{ index: FootageIndex; song?: Pick<Song, "id" | "dur" | "title"> }> {
  const db = libraryDb();
  const rowStmt = db.prepare("SELECT v.id, v.probe, a.title FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?");
  const extra = saved.plan.shots.flatMap((s) => [...("source" in s.src ? [s.src.source] : []), ...(s.split ?? []).map((p) => p.source)]);
  const ids = [...new Set([...edit.sources, ...extra])];

  const sources: IndexSource[] = [];
  for (const id of ids) {
    const row = rowStmt.get(id) as { id: string; probe: string | null; title: string } | undefined;
    let p: ProbeSummary | null = null;
    try {
      p = row?.probe ? (JSON.parse(row.probe) as ProbeSummary) : null;
    } catch {
      p = null;
    }
    const shots = await knownShots(id).catch(() => []);
    const timeline = (() => {
      try {
        return timelineOf(db, id);
      } catch {
        return [];
      }
    })();
    const speech = (() => {
      try {
        return !!(wordsOf(db, id)?.length);
      } catch {
        return false;
      }
    })();
    const turned = p?.rotation === 90 || p?.rotation === 270;
    const pictured = p ? !!p.vcodec && !p.cover : true;
    const w = pictured ? (turned ? p?.height : p?.width) || saved.plan.w : 0;
    const h = pictured ? (turned ? p?.width : p?.height) || saved.plan.h : 0;
    const fps = p?.fps || saved.plan.fps || 30;
    const maxEnd = Math.max(
      ...shots.map((x) => x.b),
      ...timeline.map((e) => e.b),
      ...saved.plan.shots
        .filter((s) => "source" in s.src && s.src.source === id)
        .map((s) => ("source" in s.src ? s.src.inS + sourceSpan(s.dur, s.speed, s.ramp) : 0)),
      0,
    );
    const dur = p?.duration || maxEnd;
    const usableShots: IndexShot[] = shots.length ? shots : pictured && dur > 0 ? [{ a: 0, b: dur, motion: 0.5 }] : [];
    sources.push({
      id,
      title: row?.title ?? id,
      dur,
      fps,
      w,
      h,
      speech,
      sound: p ? mayHaveAudio(p) : true,
      shots: usableShots,
      ...(timeline.length ? { timeline } : {}),
      ...(typeof p?.capturedAt === "number" && Number.isFinite(p.capturedAt) ? { capturedAt: p.capturedAt } : {}),
    });
  }

  const index: FootageIndex = { sources };
  let song: Pick<Song, "id" | "dur" | "title"> | undefined;
  if (saved.plan.lead.type === "song") {
    const lead = saved.plan.lead;
    const sr = rowStmt.get(lead.source) as { id: string; probe: string | null; title: string } | undefined;
    let sp: ProbeSummary | null = null;
    try {
      sp = sr?.probe ? (JSON.parse(sr.probe) as ProbeSummary) : null;
    } catch {
      sp = null;
    }
    const cutDur = saved.plan.shots.reduce((t, s) => Math.max(t, s.at + s.dur), 0);
    song = { id: lead.source, title: sr?.title ?? lead.source, dur: sp?.duration || lead.startS + Math.max(cutDur, 30) + 30 };
    const cached = await cachedBeats(lead.source).catch(() => null);
    const beat: SongBeats = cached
      ? { ...cached, source: lead.source, startS: lead.startS }
      : { source: lead.source, startS: lead.startS, bpm: 120, beats: [], downbeats: [], strong: [], sections: [] };
    index.song = beat;
    index.sources = index.sources.filter((s) => s.id !== song!.id || hasPicture(s));
  }
  return { index, ...(song ? { song } : {}) };
}

/** One shot of the current plan as a prompt line. */
function currentShotLine(s: PlanShot, k: number, index: FootageIndex, failed: boolean): string {
  const span = sourceSpan(s.dur, s.speed, s.ramp);
  const from = "source" in s.src
    ? `${tagOf(index, s.src.source)} in=${s.src.inS.toFixed(2)}s (${s.src.inS.toFixed(2)}–${(s.src.inS + span).toFixed(2)}s)`
    : `generated ${s.src.generate.style}`;
  return `  ${k + 1}. ${from}, dur=${s.dur.toFixed(2)}s${s.why ? ` · why: ${s.why}` : ""}${failed ? "  ← FAILED" : ""}`;
}

/**
 * Attempts a single silent pre-Review repair of `saved.plan` from `critique`.
 * Returns `{ plan, notes }` if the AI produced a valid, changed plan; `null` if unchanged or empty.
 */
export async function fixPlannedCut(
  edit: EditMeta,
  actor: string,
  _variant: string,
  saved: PlannedVersion,
  critique: Critique,
  signal: AbortSignal,
): Promise<{ plan: EditPlan; notes: string[] } | null> {
  const route = aiFor(whoFor(actor), "editor", LABEL);
  if (route.off) throw new NeedsKey(route.off);

  const { index, song } = await buildFixIndex(edit, saved);
  const failByNum = new Map(critique.fails.map((f) => [f.n, f]));
  const banned = new Map<string, Array<[number, number]>>();
  const failLines = critique.fails.map((f) => {
    const shot = saved.plan.shots[f.n - 1];
    let range = "";
    if (shot && "source" in shot.src && f.fix !== "reorder") {
      const a = shot.src.inS;
      const b = a + sourceSpan(shot.dur, shot.speed, shot.ramp);
      banned.set(shot.src.source, [...(banned.get(shot.src.source) ?? []), [a, b]]);
      range = ` — ${tagOf(index, shot.src.source)} @ ${a.toFixed(2)}–${b.toFixed(2)}s (DO NOT REUSE)`;
    }
    return `  - Shot ${f.n}: ${f.why}${f.fix ? ` [fix: ${f.fix}]` : ""}${f.want ? ` [want: ${f.want}]` : ""}${range}`;
  });

  // Clean catalog for the prompt: drop junk, flawed stretches, and any stretch overlapping a failed range
  const cleanIndex: FootageIndex = {
    sources: index.sources.map((s) => {
      const bad = banned.get(s.id) ?? [];
      const shots = s.shots.filter((x) => !isJunk(x) && !x.flaws?.length && !overlapsAny(x.a, x.b, bad));
      const timeline = s.timeline?.filter((e) => !overlapsAny(e.a, e.b, bad));
      return { ...s, shots, ...(timeline?.length ? { timeline } : { timeline: undefined }) };
    }),
  };
  // Enforced index for repairPlan: mark banned ranges (and flawed stretches whenever clean footage exists) as junk so
  // repairPlan's junkAt / nextBest / spare never re-insert rejected or flawed ranges.
  const repairIndex: FootageIndex = {
    ...(index.song ? { song: index.song } : {}),
    sources: index.sources.map((s) => {
      const bad = banned.get(s.id) ?? [];
      const wasLogged = logged(s);
      const clean = s.shots.filter((x) => !isJunk(x) && !x.flaws?.length && !overlapsAny(x.a, x.b, bad));
      const base = clean.length ? clean : s.shots.filter((x) => !isJunk(x) && !overlapsAny(x.a, x.b, bad));
      const blocked: IndexShot[] = bad.map(([a, b]) => ({ a, b, motion: 0, junk: "failed", ...(wasLogged ? { action: 0 } : {}) }));
      const flawedBlocks: IndexShot[] = clean.length ? s.shots.filter((x) => !isJunk(x) && !!x.flaws?.length).map((x) => ({ ...x, junk: "flawed" })) : [];
      const origJunk = s.shots.filter((x) => isJunk(x));
      const shots = [...base, ...blocked, ...flawedBlocks, ...origJunk];
      return { ...s, shots: shots.length ? shots : s.shots };
    }),
  };

  const lines = shotLines(cleanIndex);
  const timed = timelineLines(cleanIndex);
  const chrono = filmingInfo(index, song?.id);
  const catalog = cleanIndex.sources
    .filter((s, k) => hasPicture(index.sources[k]!))
    .map((s) => {
      const head = `${tagOf(index, s.id)} ${JSON.stringify(s.title)}: ${s.dur.toFixed(1)} s, ${s.w}x${s.h} at ${Math.round(s.fps)} fps${s.sound === false ? ", no sound" : ", sound"}${chrono.tagFor(s.id)}`;
      const own = lines.get(s.id);
      const fallback = !own ? s.shots.slice(0, 24).map((x) => `  ${x.a.toFixed(1)}–${x.b.toFixed(1)}s${x.camera ? ` · ${x.camera}` : ""}${x.desc ? `: ${x.desc}` : ""}`) : [];
      const t = timed.get(s.id) ?? [];
      return [head, ...(own ?? fallback), ...t].join("\n");
    });

  const [workspace, style] = await Promise.all([workspaceSetup(edit, 6000), styleBlock(edit.style, edit)]);
  const cutDur = saved.plan.shots.reduce((t, s) => Math.max(t, s.at + s.dur), 0);
  const len = lengthOf(edit.brief, edit.targetS);

  const parts = [`Brief:\n${edit.brief.trim() || "(none: a good edit of this footage)"}`];
  if (workspace.trim()) parts.push(`The workspace's setup:\n${workspace.trim()}`);
  if (style.trim()) parts.push(style.trim());
  if (edit.feedback?.length) parts.push(`User notes:\n${noteLines(edit.feedback).join("\n")}`);
  const targetLine = len.max
    ? len.about
      ? `Target length: about ${len.max} s (never longer).`
      : `Target length: ${len.min ? `${len.min}–` : "at most "}${len.max} s.`
    : `Target length: keep near ${cutDur.toFixed(1)} s.`;
  parts.push(
    `Current plan (${cutDur.toFixed(1)} s, ${saved.plan.shots.length} shots, kind=${JSON.stringify(saved.plan.kind)}, ${saved.plan.w}x${saved.plan.h} @ ${saved.plan.fps} fps, lead=${saved.plan.lead.type}). ${targetLine}\n${saved.plan.shots.map((s, k) => currentShotLine(s, k, index, failByNum.has(k + 1))).join("\n")}`,
  );
  const critiqueParts = [...(critique.flow ? [`Narrative flow issue: ${critique.flow}`] : []), ...(failLines.length ? [`Failed shots:\n${failLines.join("\n")}`] : [])];
  parts.push(`Critique findings to fix:\n${critiqueParts.join("\n")}`);
  if (chrono.orderLine) parts.push(chrono.orderLine);
  if (song && index.song?.beats.length) parts.push(songPromptBlock(song, index.song, len.max || cutDur));
  if (catalog.length) parts.push(`Clean available footage (failed ranges, junk, and flawed stretches excluded):\n${catalog.join("\n")}`);

  let raws: Record<string, unknown>[];
  try {
    raws = await completeWithFallback(FIX_SYSTEM, parts.join("\n\n"), signal, parsePlans, route);
  } catch (e) {
    const away = macAway(e);
    if (away) throw new NeedsKey(away.message);
    throw e;
  }
  if (signal.aborted || !raws.length) return null;

  const raw = raws[0]!;
  const rawShots = Array.isArray(raw.shots) ? raw.shots : [];
  // Pure no-op keep of every shot in its original order: treat as unchanged and file Round 1 as-is
  if (
    rawShots.length === saved.plan.shots.length &&
    rawShots.every((x, idx) => isObj(x) && x.keep !== undefined && Math.round(Number(x.keep)) === idx + 1)
  ) {
    return null;
  }
  // Never allow {"keep": n} to silently preserve a failed shot (except "reorder", which moves an intact shot)
  const sanitizedShots = rawShots.flatMap((x) => {
    if (!isObj(x) || x.keep === undefined) return [x];
    const n = Math.round(Number(x.keep));
    const fail = failByNum.get(n);
    if (!fail || fail.fix === "reorder") return [x];
    if (fail.fix === "drop") return [];
    const prev = saved.plan.shots[n - 1];
    if (!prev || !("source" in prev.src)) return [];
    // Convert banned keep into an explicit shot so repairPlan moves it off the banned range onto clean footage
    return [{ src: prev.src.source, in: prev.src.inS, dur: prev.dur, speed: prev.speed ?? 1, sound: prev.sound, ...(prev.why ? { why: prev.why } : {}) }];
  });

  const answer: Record<string, unknown> = {
    ...(saved.plan.variation ? { variation: saved.plan.variation } : {}),
    ...(saved.plan.texts ? { texts: saved.plan.texts } : {}),
    ...raw,
    shots: sanitizedShots,
    kind: saved.plan.kind,
    lead: saved.plan.lead.type,
  };
  const repairCtx: RepairContext = {
    index: repairIndex,
    ...(song ? { song } : {}),
    targetS: edit.targetS,
    size: { w: saved.plan.w, h: saved.plan.h, fps: saved.plan.fps },
    fixedSize: true,
    gen: styles().map((g) => g.id),
    brief: edit.brief,
    last: saved.plan,
  };
  const repaired = repairPlan(answer, repairCtx);
  if (saved.plan.lead.type === "voice") {
    repaired.plan.lead = saved.plan.lead;
  } else if (saved.plan.lead.type === "song" && repaired.plan.lead.type === "song" && saved.plan.lead.gainDb !== undefined) {
    repaired.plan.lead = { ...repaired.plan.lead, gainDb: saved.plan.lead.gainDb };
  }
  if (!repaired.plan.shots.length || planSignature(repaired.plan) === planSignature(saved.plan)) return null;

  const n = critique.fails.length;
  const fixNote = n > 0
    ? `Fixed before Review: updated ${n} failing ${n === 1 ? "shot" : "shots"}`
    : "Fixed before Review: improved narrative flow";
  return { plan: repaired.plan, notes: [...saved.notes, ...repaired.notes, fixNote] };
}
