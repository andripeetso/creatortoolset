import { useEffect, useMemo, useRef, useState } from "react";
import { BookOpen, Captions, ScanText, X } from "lucide-react";
import { clock } from "@/lib/screen-timeline";
import { keptParts, remainingParts, planZooms, type ScreenEvents, type ScreenLook } from "@/lib/screen-recording";
import { heardTracks } from "@/lib/screen-sound";
import { audibleWords, pauses, quietTyping, sentences, styleOf, typingParts, type Area } from "@/lib/screen-edit";
import { downloadText, slugFilename } from "@/lib/download";
import type { ScreenSource } from "@/lib/screen-source";
import type { Player } from "./usePlayer";
import { Flags } from "./Details";
import { Group, PanelButton, Segmented, SliderRow, SwitchRow, Swatches } from "./controls";

type Edit = (patch: Partial<ScreenLook>) => void;
type Run = "words" | "covers" | "clean" | "guide";
type Props = {
  workspace: string;
  hasCamera: boolean;
  look: ScreenLook;
  events: ScreenEvents;
  duration: number;
  player: Player;
  change: Edit;
  wave: number[];
  reading: boolean;
  canStudy: boolean;
  waveError?: boolean;
  job: ReturnType<typeof useRecordingJob>;
};
const styleKey = (workspace: string) => "screen-recording-styles:" + workspace;
type StyleBook = { names: Record<string, Partial<ScreenLook>>; selected?: string };
function readBook(workspace: string): StyleBook {
  try {
    const book = JSON.parse(localStorage.getItem(styleKey(workspace)) ?? "null");
    if (book?.names && typeof book.names === "object") return book;
  } catch {
    /* no saved choices */
  }
  return { names: {} };
}
function styleForTake(style: Partial<ScreenLook>, hasCamera: boolean) {
  return hasCamera ? style : { ...style, camera: undefined };
}

export function workspaceStyle(workspace: string, hasCamera: boolean) {
  const book = readBook(workspace);
  const style = book.selected && book.names[book.selected];
  return style ? styleForTake(style, hasCamera) : undefined;
}

function availableGaps(look: ScreenLook, duration: number, events: ScreenEvents, wave: number[]) {
  const parts = keptParts(look, duration);
  const gaps = pauses(wave, { ...events, words: audibleWords(events, look), markers: look.markers ?? events.markers })
    .filter((g) => parts.some((p) => p.start < g.end && p.end > g.start));
  const cuts = [...(look.cuts ?? []), ...gaps];
  return remainingParts({ trim: look.trim, cuts }, duration).length ? gaps : [];
}

/** Stay mounted while changing inspector tabs. A late answer must never undo newer cuts. */
export function useRecordingJob(
  source: ScreenSource,
  latest: { current: ScreenLook | null },
  update: (data: Partial<ScreenEvents>, patch: Partial<ScreenLook>) => void,
) {
  const [progress, setProgress] = useState<{ name: Run; part: number } | null>(null);
  const [notice, setNotice] = useState("");
  const abort = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      abort.current?.abort();
      abort.current = null;
    },
    [source.url],
  );
  const run = async (name: Run, props: Pick<Props, "look" | "events" | "wave" | "duration" | "waveError" | "canStudy">) => {
    if (abort.current) return;
    const { look, events, wave, duration, waveError, canStudy } = props;
    const tracks = heardTracks(look, events);
    const track = tracks.voice ?? tracks.sound;
    const control = new AbortController();
    const { signal } = control;
    abort.current = control;
    const report = (part: number) => {
      if (!signal.aborted) setProgress({ name, part });
    };
    report(0);
    setNotice("");
    try {
      if (name === "guide") {
        const { makeScreenGuide } = await import("@/lib/screen-guide");
        const html = await makeScreenGuide(source, events, look, duration, signal, report);
        if (!signal.aborted) downloadText(slugFilename(source.name + " guide", "html"), html, "text/html;charset=utf-8");
        return;
      }
      const patch: Partial<ScreenLook> = {};
      let data: Partial<ScreenEvents> = {};
      let warning = "";
      if (name === "covers" || name === "words" || (name === "clean" && canStudy && track !== null && !audibleWords(events, look)?.length)) {
        try {
          data = await source.study!(name === "covers" ? "covers" : "words", signal, report, name === "covers" ? 0 : track ?? 0);
          if (data.words) {
            patch.transcriptReady = true;
            patch.captions = !!data.words.length;
            if (!data.words.length) warning = "No speech found";
          }
          if (data.covers) {
            patch.coverSensitive = !!data.covers.length;
            warning = data.covers.length
              ? "Check the covers before sharing. Moving or briefly visible text can be missed."
              : "No matching text found. Check the recording before sharing.";
          }
        } catch (error) {
          if (name !== "clean") throw error;
          warning = (error as Error).message;
        }
      }
      if (signal.aborted) return;
      if (name === "clean") {
        const current = latest.current ?? look;
        if (look.voice !== current.voice || look.sound !== current.sound) {
          throw new Error("The audio selection changed. Run cleanup again with the new sound settings.");
        }
        const input = { ...events, ...data };
        input.words = audibleWords(input, current);
        const gaps = availableGaps(current, duration, input, wave);
        patch.cuts = [...(current.cuts ?? []), ...gaps];
        if (!waveError) patch.speeds = quietTyping(input, track === null ? null : wave, 3);
        patch.voicePolish = true;
        patch.autoFrame = true;
        patch.follow = "auto";
        patch.avoidCamera = true;
        patch.stabilize = true;
        patch.zooms = planZooms(input, duration, { ...current, cuts: patch.cuts });
        if (input.words?.length) patch.captions = true;
        warning = `${gaps.length} pauses shortened · ${patch.speeds?.length ?? 0} typing runs sped up` + (warning ? " · " + warning : "");
      }
      update(data, patch);
      setNotice(warning);
    } catch (e) {
      if (!signal.aborted) setNotice((e as Error).message || "Could not finish this recording");
    } finally {
      if (abort.current === control) {
        abort.current = null;
        setProgress(null);
      }
    }
  };
  return { progress, notice, run, stop: () => abort.current?.abort() };
}

const item = "flex items-center gap-2 rounded-lg bg-zinc-900 px-2.5 py-2 text-xs text-zinc-300";
function Styles({ look, workspace, change, hasCamera }: Props) {
  const [book, setBook] = useState(() => readBook(workspace));
  const [name, setName] = useState("");
  const [error, setError] = useState(false);
  const save = (b: StyleBook) => {
    try {
      localStorage.setItem(styleKey(workspace), JSON.stringify(b));
      setBook(b);
      setError(false);
    } catch {
      setError(true);
    }
  };
  return (
    <Group title="Workspace styles">
      <div className="flex gap-2">
        <input
          className="min-w-0 flex-1 rounded-lg bg-zinc-900 p-2 text-xs"
          aria-label="Style name"
          placeholder="Style name"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <button
          type="button"
          className="rounded-lg bg-violet-600 px-3 text-xs text-white disabled:opacity-50"
          disabled={!name.trim()}
          onClick={() => {
            save({ ...book, names: { ...book.names, [name.trim()]: styleOf(look) } });
            setName("");
          }}
        >
          Save style
        </button>
      </div>
      {Object.entries(book.names).map(([id, style]) => (
        <div key={id} className={item}>
          <button className="min-w-0 flex-1 truncate text-left" title="Apply style" onClick={() => change(styleForTake(style, hasCamera))}>
            {id}
          </button>
          <button
            className={book.selected === id ? "text-violet-300" : "text-zinc-400"}
            onClick={() => save({ ...book, selected: book.selected === id ? undefined : id })}
          >
            {book.selected === id ? "Default" : "Use by default"}
          </button>
          <button
            aria-label={"Remove " + id}
            onClick={() => {
              const names = { ...book.names };
              delete names[id];
              save({ names, selected: book.selected === id ? undefined : book.selected });
            }}
          >
            <X size={14} />
          </button>
        </div>
      ))}
      {error && <p className="text-xs text-amber-300">Could not save styles on this computer</p>}
      <p className="text-xs text-zinc-400">The default applies to new recordings in this workspace on this computer.</p>
    </Group>
  );
}

function Areas({ look, player, duration, change }: Props) {
  const [picked, select] = useState(0);
  const areas = look.areas ?? [];
  const active = areas[picked];
  const [kind, setKind] = useState<Area["kind"]>("highlight");
  const canvas = useRef<HTMLCanvasElement>(null);
  const [from, setFrom] = useState<{ x: number; y: number } | null>(null);
  const set = (patch: Partial<Area>) => change({ areas: areas.map((a, i) => (i === picked ? { ...a, ...patch } : a)) });
  useEffect(() => {
    const draw = () => {
      const ctx = canvas.current?.getContext("2d");
      if (ctx) player.drawSource(ctx);
    };
    draw();
    return player.onFrame(draw);
  }, [player]);
  const ratio = player.ratio() || 16 / 9;
  const pos = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const clamp = (x: number) => Math.max(0, Math.min(1, x));
    return { x: clamp((e.clientX - r.left) / r.width), y: clamp((e.clientY - r.top) / r.height) };
  };
  const labels = { highlight: "Highlight", cover: "Cover", blur: "Blur", lens: "Lens" };
  return (
    <Group title="Screen details">
      <Segmented
        label="Effect"
        value={kind}
        onChange={setKind}
        options={(Object.keys(labels) as Area["kind"][]).map((id) => ({ id, label: labels[id] }))}
      />
      <p className="text-xs text-zinc-400">Drag on the original picture to add a region at the playhead.</p>
      <div className="relative overflow-hidden rounded-lg border border-zinc-700">
        <canvas
          ref={canvas}
          width={560}
          height={Math.round(560 / ratio)}
          aria-label="Draw a region"
          className="block w-full cursor-crosshair touch-none"
          onPointerDown={(e) => {
            player.pause();
            e.currentTarget.setPointerCapture(e.pointerId);
            const start = Math.min(player.time(), Math.max(0, duration - 0.1));
            const p = pos(e);
            setFrom(p);
            select(areas.length);
            change({ areas: [...areas, { ...p, w: 0.01, h: 0.01, start, end: Math.min(duration, start + 3), kind }] });
          }}
          onPointerMove={(e) => {
            if (!from || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
            const p = pos(e);
            set({
              x: Math.min(from.x, p.x),
              y: Math.min(from.y, p.y),
              w: Math.max(0.005, Math.abs(p.x - from.x)),
              h: Math.max(0.005, Math.abs(p.y - from.y)),
            });
          }}
          onLostPointerCapture={() => setFrom(null)}
        />
        {active && (
          <div
            className="pointer-events-none absolute border-2 border-amber-300 bg-amber-300/10"
            style={{
              left: active.x * 100 + "%",
              top: active.y * 100 + "%",
              width: active.w * 100 + "%",
              height: active.h * 100 + "%",
            }}
          />
        )}
      </div>
      {areas.map((a, i) => (
        <div className={item} key={i}>
          <button
            type="button"
            className={i === picked ? "flex-1 text-left text-violet-300" : "flex-1 text-left"}
            onClick={() => {
              select(i);
              player.seek(a.start);
            }}
          >
            {labels[a.kind]} · {clock(a.start, true)} – {clock(a.end, true)}
          </button>
          <button
            aria-label="Remove region"
            onClick={() => {
              change({ areas: areas.filter((_, j) => j !== i) });
              select(0);
            }}
          >
            <X size={14} />
          </button>
        </div>
      ))}
      {active && (
        <>
          <details className="space-y-3 text-xs text-zinc-300">
            <summary className="cursor-pointer">Adjust region</summary>
            {(["x", "y", "w", "h"] as const).map((k) => (
              <SliderRow
                key={k}
                label={{ x: "Horizontal", y: "Vertical", w: "Width", h: "Height" }[k]}
                min={k === "x" || k === "y" ? 0 : 0.005}
                max={Math.max(0.005, 1 - active[({ x: "w", y: "h", w: "x", h: "y" } as const)[k]])}
                step={0.005}
                value={active[k]}
                format={(n) => Math.round(n * 100) + "%"}
                onChange={(n) => set({ [k]: n })}
              />
            ))}
          </details>
          <SliderRow
            label="Starts"
            value={active.start}
            min={0}
            max={Math.max(0.01, active.end - 0.05)}
            step={0.01}
            format={(n) => clock(n, true)}
            onChange={(start) => set({ start })}
          />
          <SliderRow
            label="Ends"
            value={active.end}
            min={active.start + 0.05}
            max={duration}
            step={0.01}
            format={(n) => clock(n, true)}
            onChange={(end) => set({ end })}
          />
          <PanelButton onClick={() => set({ start: 0, end: duration })}>Use for the whole recording</PanelButton>
        </>
      )}
    </Group>
  );
}

function Transcript({ events, look, change, player, duration }: Props) {
  const words = audibleWords(events, look);
  const lines = useMemo(() => sentences(words ?? []), [words]);
  if (!lines.length) return null;
  const parts = keptParts(look, duration);
  return (
    <Group title="Transcript">
      <SwitchRow label="Show captions" checked={!!look.captions} onChange={(captions) => change({ captions })} />
      {look.captions && (
        <>
          <SliderRow
            label="Caption size"
            value={look.captionSize ?? 1}
            min={0.6}
            max={1.8}
            step={0.1}
            format={(v) => v.toFixed(1) + "×"}
            onChange={(captionSize) => change({ captionSize })}
          />
          <Swatches
            label="Caption colour"
            value={look.captionColour ?? "#ffffff"}
            options={["#ffffff", "#fde68a", "#a5f3fc", "#c4b5fd"].map((c) => ({ id: c, label: c, fill: c }))}
            onChange={(captionColour) => change({ captionColour })}
          />
        </>
      )}
      <div className="max-h-80 space-y-2 overflow-y-auto">
        {lines.map((line, i) => {
          const cut = !parts.some((p) => line.start >= p.start && line.start < p.end);
          const last = parts.every((p) => line.start - p.start <= 0.01 && p.end - line.end <= 0.01);
          const mine = (look.cuts ?? []).some((p) => p.start === line.start && p.end === line.end);
          return (
            <div className={item} key={i}>
              <button
                type="button"
                className={"flex-1 text-left " + (cut ? "line-through opacity-50" : "")}
                onClick={() => {
                  player.pause();
                  player.seek(line.start);
                }}
              >
                <span className="mr-2 text-zinc-500">{clock(line.start, true)}</span>
                {line.text}
              </button>
              <button
                type="button"
                disabled={(cut || last) && !mine}
                title={last && !mine ? "Keep at least one section of the recording" : undefined}
                className="text-violet-300 disabled:opacity-40"
                onClick={() => {
                  const cuts = look.cuts ?? [];
                  change({
                    cuts: mine
                      ? cuts.filter((p) => p.start !== line.start || p.end !== line.end)
                      : [...cuts, { start: line.start, end: line.end }],
                  });
                }}
              >
                {mine ? "Restore" : "Cut"}
              </button>
            </div>
          );
        })}
      </div>
    </Group>
  );
}

export function EditingTools(props: Props) {
  const { look, change, player, job, events, wave, canStudy, waveError, reading } = props;
  const tracks = heardTracks(look, events);
  const hasSound = (tracks.voice ?? tracks.sound) !== null;
  const [tab, setTab] = useState<"clean" | "details" | "words" | "style">("clean");
  const runs = useMemo(() => typingParts(events.keys ?? []), [events.keys]);
  const gaps = useMemo(
    () => availableGaps(look, props.duration, events, wave),
    [wave, events, look, props.duration],
  );
  const act = (name: Run) => void job.run(name, props);
  return (
    <>
      <Segmented
        label="Editing tools"
        value={tab}
        onChange={setTab}
        options={[
          { id: "clean", label: "Timing" },
          { id: "details", label: "Masks" },
          { id: "words", label: "Text" },
          { id: "style", label: "Styles" },
        ]}
      />
      {waveError && <p role="status" className="text-xs text-amber-300">Could not read all enabled audio. Cleanup will leave pauses and typing speed unchanged.</p>}
      {job.progress ? (
        <PanelButton onClick={job.stop}>
          Stop {{ words: "transcribing", covers: "scanning", clean: "cleanup", guide: "making guide" }[job.progress.name]}{" "}
          {job.progress.part > 0 ? Math.round(job.progress.part * 100) + "%" : ""}
        </PanelButton>
      ) : (
        job.notice && (
          <p role="status" className="text-xs text-zinc-300">
            {job.notice}
          </p>
        )
      )}
      {tab === "clean" && (
        <>
          <Group title="Tutorial">
            {reading ? (
              <p className="text-xs text-zinc-400">Reading audio…</p>
            ) : (
              !job.progress && (
                <PanelButton tone="accent" onClick={() => act("clean")}>
                  Clean up tutorial
                </PanelButton>
              )
            )}
            <p className="text-xs text-zinc-400">
              Frame clicks and keep the camera clear of the action{hasSound && !waveError ? ", with shorter pauses and enhanced speech" : ""}
              {canStudy && hasSound ? " and captions" : ""}.
            </p>
            <PanelButton
              onClick={() =>
                change({
                  shape: "9:16",
                  fill: true,
                  follow: "auto",
                  autoFrame: true,
                  zooms: planZooms(events, props.duration, { ...look, shape: "9:16", fill: true }),
                })
              }
            >
              Reframe for vertical video
            </PanelButton>
            {!job.progress && (
              <PanelButton onClick={() => act("guide")}>
                <BookOpen />
                Save illustrated guide…
              </PanelButton>
            )}
          </Group>
          {gaps.length > 0 && (
            <PanelButton onClick={() => change({ cuts: [...(look.cuts ?? []), ...gaps] })}>
              Shorten {gaps.length} quiet {gaps.length === 1 ? "pause" : "pauses"}
            </PanelButton>
          )}
          {runs.length > 0 && (
            <Group title="Typing speed">
              <Segmented
                label="Typing speed"
                value={String(look.speeds?.[0]?.rate ?? 1)}
                options={[1, 2, 3, 4].map((n) => ({ id: String(n), label: n + "×" }))}
                onChange={(s) => change({ speeds: s === "1" ? [] : runs.map(({ start, end }) => ({ start, end, rate: Number(s) })) })}
              />
              <p className="text-xs text-zinc-400">
                Changes picture and sound for {runs.length} typing {runs.length === 1 ? "run" : "runs"}.
              </p>
            </Group>
          )}
          <Flags player={player} look={look} change={change} recorded={events.markers ?? []} />
        </>
      )}
      {tab === "details" && (
        <>
          {canStudy && (
            <Group title="Sensitive text">
              {!job.progress && (
                <PanelButton onClick={() => act("covers")}>
                  <ScanText />
                  Scan for sensitive text
                </PanelButton>
              )}
              <p className="text-xs text-zinc-400">
                Checks twice a second on this Mac for emails, numbers and labelled secrets. Review before sharing.
              </p>
              {!!events.covers?.length && (
                <SwitchRow
                  label="Show automatic covers"
                  checked={!!look.coverSensitive}
                  onChange={(coverSensitive) => change({ coverSensitive })}
                />
              )}
            </Group>
          )}
          <Areas {...props} />
        </>
      )}
      {tab === "words" && (
        <>
          {canStudy && hasSound && !job.progress && (
            <PanelButton onClick={() => act("words")}>
              <Captions />
              Transcribe on this Mac
            </PanelButton>
          )}
          {!hasSound && <p className="text-xs text-zinc-400">No audio is enabled.</p>}
          {hasSound && !canStudy && !events.words && (
            <p className="text-xs text-zinc-400">Open a local recording in the latest Mac app to transcribe.</p>
          )}
          <Transcript {...props} />
        </>
      )}
      {tab === "style" && <Styles {...props} />}
    </>
  );
}
