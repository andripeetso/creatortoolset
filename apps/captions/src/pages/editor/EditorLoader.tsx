import type { ReactNode } from "react";
import type { Timeline } from "@contracts/editor";

export type EditorLoadStage = "materializing" | "starting" | "loading" | "preparing";

const STAGE_LABEL: Record<EditorLoadStage, string> = {
  materializing: "Splitting into editable tracks…",
  starting: "Opening editor",
  loading: "Loading timeline",
  preparing: "Preparing media",
};

const clipCount = (tl: Timeline) =>
  Object.values(tl.tracks).reduce((sum, track) => sum + (track?.items.length ?? 0), 0);

const formatSpec = (tl: Timeline) => {
  const parts: string[] = [];
  if (tl.width > 0 && tl.height > 0) parts.push(`${tl.width}×${tl.height}`);
  if (tl.fps > 0) parts.push(`${Number.isInteger(tl.fps) ? tl.fps : tl.fps.toFixed(2)} fps`);
  return parts.join(" · ");
};

/** Compact dark NLE mini-timeline preview with sweeping playhead, shared across editor and materialization loaders. */
export function EditorMiniTimeline({ animated = true }: { animated?: boolean }) {
  return (
    <div
      aria-hidden="true"
      className="relative h-16 overflow-hidden rounded-lg border border-white/[0.07] bg-[#0b0b0f] px-2.5 pt-3.5 pb-2"
    >
      {/* Micro ruler ticks */}
      <div className="absolute inset-x-2.5 top-0 flex h-3 items-end justify-between border-b border-white/[0.06] pb-0.5">
        {Array.from({ length: 17 }).map((_, i) => (
          <span key={i} className={`w-px ${i % 4 === 0 ? "h-1.5 bg-white/25" : "h-1 bg-white/10"}`} />
        ))}
      </div>

      {/* Track bars */}
      <div className="flex h-full flex-col justify-between pt-1">
        <div className="flex items-center gap-1">
          <span className="h-2.5 w-[44%] rounded-[2px] border border-sky-400/35 bg-sky-500/25" />
          <span className="h-2.5 w-[30%] rounded-[2px] border border-sky-400/30 bg-sky-500/20" />
        </div>
        <div className="flex items-center gap-1">
          <span className="h-2.5 w-[22%] rounded-[2px] border border-violet-400/35 bg-violet-500/25" />
          <span className="h-2.5 w-[31%] rounded-[2px] border border-violet-400/35 bg-violet-500/30" />
          <span className="h-2.5 w-[19%] rounded-[2px] border border-violet-400/30 bg-violet-500/20" />
          <span className="h-2.5 w-[24%] rounded-[2px] border border-violet-400/35 bg-violet-500/25" />
        </div>
        <div className="flex items-center gap-1">
          <span className="h-2 w-[88%] rounded-[2px] border border-emerald-400/30 bg-emerald-500/20" />
        </div>
      </div>

      {/* Playhead */}
      <div
        className={`pointer-events-none absolute inset-y-0 -translate-x-1/2 ${
          animated ? "editor-playhead-sweep" : "left-[36%]"
        }`}
      >
        <div className="mx-auto h-2 w-2.5 rounded-t-[2px] bg-sky-400 [clip-path:polygon(0_0,100%_0,100%_55%,50%_100%,0_55%)]" />
        <div className="mx-auto h-full w-[1.5px] bg-sky-400 shadow-[0_0_10px_rgba(56,189,248,0.85)]" />
      </div>
    </div>
  );
}

function stageStatusText(stage: EditorLoadStage, timeline?: Timeline | null): string {
  const clips = timeline ? clipCount(timeline) : 0;
  return stage === "preparing" && clips > 0
    ? `Preparing ${clips} ${clips === 1 ? "clip" : "clips"}`
    : STAGE_LABEL[stage];
}

export interface EditorLoaderProps {
  stage: EditorLoadStage;
  detail?: string;
  editName?: string;
  draftLabel?: string;
  timeline?: Timeline | null;
  footer?: ReactNode;
}

/** Shared studio loader card (mini-timeline + stage readout + gradient bar), used inline in dialogs or inside EditorLoader. */
export function EditorLoaderCard({
  stage,
  detail,
  editName,
  draftLabel,
  timeline,
  footer,
  bare = false,
}: EditorLoaderProps & { bare?: boolean }) {
  const statusText = stageStatusText(stage, timeline);
  const spec = timeline ? formatSpec(timeline) : "";
  const body = (
    <>
      <EditorMiniTimeline />
      <div className="space-y-2.5">
        {(editName || draftLabel) && (
          <div className="flex items-center justify-between gap-2">
            <span className="min-w-0 truncate text-[13px] font-medium text-zinc-100">
              {editName || draftLabel}
            </span>
            {editName && draftLabel && (
              <span className="shrink-0 rounded bg-white/[0.06] px-1.5 py-0.5 text-[11px] text-zinc-400">
                {draftLabel}
              </span>
            )}
          </div>
        )}

        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="flex min-w-0 items-center gap-2 text-zinc-300">
              <span className="size-1.5 shrink-0 rounded-full bg-sky-400 motion-safe:animate-pulse" />
              <span className="truncate">{statusText}</span>
            </span>
            {spec && (
              <span className="shrink-0 font-mono text-[11px] tabular-nums text-zinc-500">
                {spec}
              </span>
            )}
          </div>
          {detail && (
            <p className="truncate pl-3.5 text-[11px] text-zinc-400">{detail}</p>
          )}
        </div>

        <div className="relative h-[2px] w-full overflow-hidden rounded-full bg-white/[0.07]">
          <div className="editor-loader-sweep absolute inset-y-0 w-1/3 rounded-full bg-gradient-to-r from-transparent via-sky-400 to-violet-400" />
        </div>
      </div>
      {footer && <div className="flex items-center justify-end gap-2 pt-0.5">{footer}</div>}
    </>
  );

  if (bare) return body;

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={statusText}
      className="flex flex-col gap-3.5 rounded-xl border border-white/[0.08] bg-[#131318] p-4 text-zinc-200 shadow-inner"
    >
      {body}
    </div>
  );
}

/** Full-viewport dark NLE studio silhouette backdrop framing a centered studio card. */
export function EditorLoaderShell({
  children,
  role = "status",
  ariaLabel,
  cardClassName = "max-w-[336px] px-5 py-4",
}: {
  children: ReactNode;
  role?: "status" | "region";
  ariaLabel?: string;
  cardClassName?: string;
}) {
  return (
    <div
      role={role}
      aria-live={role === "status" ? "polite" : undefined}
      aria-label={ariaLabel}
      className="relative flex h-full w-full flex-1 flex-col overflow-hidden bg-[#0d0d10] text-zinc-200 select-none"
    >
      {/* Subtle NLE workspace silhouette matching the editor's pane proportions */}
      <div aria-hidden="true" className="pointer-events-none flex min-h-0 flex-1 flex-col opacity-55">
        <div className="flex h-7 shrink-0 items-center justify-between border-b border-white/[0.045] bg-white/[0.015] px-3">
          <div className="flex items-center gap-3">
            {[24, 20, 22, 40, 34, 34, 24].map((w, i) => (
              <span key={i} className="h-1.5 rounded-full bg-white/[0.06]" style={{ width: w }} />
            ))}
          </div>
          <div className="flex items-center gap-2">
            {[36, 32, 54].map((w, i) => (
              <span key={i} className="h-3 rounded bg-white/[0.05]" style={{ width: w }} />
            ))}
          </div>
        </div>

        <div className="grid min-h-0 flex-[56] grid-cols-[1.05fr_1.45fr_0.95fr] divide-x divide-white/[0.045] border-b border-white/[0.045]">
          <div className="flex flex-col">
            <div className="flex h-7 items-center gap-3 border-b border-white/[0.04] px-3">
              <span className="h-1.5 w-10 rounded-full bg-white/[0.08]" />
              <span className="h-1.5 w-14 rounded-full bg-white/[0.04]" />
            </div>
          </div>

          <div className="flex flex-col">
            <div className="flex h-7 items-center gap-3 border-b border-white/[0.04] px-3">
              <span className="h-1.5 w-11 rounded-full bg-white/[0.11]" />
              <span className="h-1.5 w-14 rounded-full bg-white/[0.04]" />
            </div>
            <div className="flex flex-1 items-center justify-center p-6">
              <div className="relative aspect-video w-full max-w-[440px] rounded border border-white/[0.05] bg-black/45">
                <span className="absolute top-2 left-2 h-2.5 w-2.5 border-t border-l border-white/[0.12]" />
                <span className="absolute top-2 right-2 h-2.5 w-2.5 border-t border-r border-white/[0.12]" />
                <span className="absolute bottom-2 left-2 h-2.5 w-2.5 border-b border-l border-white/[0.12]" />
                <span className="absolute right-2 bottom-2 h-2.5 w-2.5 border-r border-b border-white/[0.12]" />
              </div>
            </div>
            <div className="flex h-8 items-center justify-between border-t border-white/[0.04] px-4">
              <span className="h-1.5 w-14 rounded-full bg-sky-400/20" />
              <div className="flex items-center gap-2">
                <span className="size-2 rounded-full bg-white/[0.07]" />
                <span className="size-2.5 rounded-full bg-white/[0.11]" />
                <span className="size-2 rounded-full bg-white/[0.07]" />
              </div>
              <span className="h-1.5 w-14 rounded-full bg-white/[0.06]" />
            </div>
          </div>

          <div className="flex flex-col">
            <div className="flex h-7 items-center gap-3 border-b border-white/[0.04] px-3">
              <span className="h-1.5 w-12 rounded-full bg-white/[0.08]" />
              <span className="h-1.5 w-12 rounded-full bg-white/[0.04]" />
            </div>
            <div className="space-y-3 p-4">
              <span className="block h-2 w-24 rounded-full bg-white/[0.06]" />
              <span className="block h-1.5 w-40 rounded-full bg-white/[0.035]" />
              <span className="block h-1.5 w-32 rounded-full bg-white/[0.035]" />
            </div>
          </div>
        </div>

        <div className="grid min-h-0 flex-[44] grid-cols-[minmax(160px,230px)_1fr_36px] divide-x divide-white/[0.045]">
          <div className="flex flex-col">
            <div className="flex h-7 items-center gap-3 border-b border-white/[0.04] px-3">
              <span className="h-1.5 w-16 rounded-full bg-white/[0.08]" />
              <span className="h-1.5 w-10 rounded-full bg-white/[0.04]" />
            </div>
            <div className="space-y-2.5 p-3">
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="flex items-center gap-2.5">
                  <span className="h-6 w-10 shrink-0 rounded-sm bg-white/[0.05]" />
                  <div className="flex-1 space-y-1.5">
                    <span className="block h-1.5 w-3/4 rounded-full bg-white/[0.06]" />
                    <span className="block h-1 w-1/2 rounded-full bg-white/[0.035]" />
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="flex min-w-0 flex-col">
            <div className="flex h-7 items-center gap-3 border-b border-white/[0.04] px-3">
              <span className="h-1.5 w-20 rounded-full bg-white/[0.08]" />
            </div>
            <div className="flex h-5 items-end justify-between border-b border-white/[0.04] px-16 pb-1">
              {Array.from({ length: 12 }).map((_, i) => (
                <span key={i} className="h-1.5 w-px bg-white/[0.08]" />
              ))}
            </div>
            <div className="flex flex-1 flex-col justify-center gap-2 px-4 py-3">
              <div className="flex items-center gap-3">
                <span className="w-7 shrink-0 font-mono text-[10px] text-white/20">V2</span>
                <div className="flex flex-1 gap-1.5">
                  <span className="h-5 w-1/3 rounded-sm bg-sky-500/[0.11] ring-1 ring-sky-400/15" />
                  <span className="h-5 w-1/4 rounded-sm bg-sky-500/[0.08] ring-1 ring-sky-400/10" />
                </div>
              </div>
              <div className="flex items-center gap-3">
                <span className="w-7 shrink-0 font-mono text-[10px] text-white/20">V1</span>
                <div className="flex flex-1 gap-1">
                  <span className="h-5 w-[18%] rounded-sm bg-violet-500/[0.12] ring-1 ring-violet-400/15" />
                  <span className="h-5 w-[24%] rounded-sm bg-violet-500/[0.10] ring-1 ring-violet-400/15" />
                  <span className="h-5 w-[15%] rounded-sm bg-violet-500/[0.12] ring-1 ring-violet-400/15" />
                  <span className="h-5 w-[28%] rounded-sm bg-violet-500/[0.09] ring-1 ring-violet-400/10" />
                </div>
              </div>
              <div className="flex items-center gap-3">
                <span className="w-7 shrink-0 font-mono text-[10px] text-white/20">A1</span>
                <div className="flex flex-1 gap-1.5">
                  <span className="h-5 w-[82%] rounded-sm bg-emerald-500/[0.11] ring-1 ring-emerald-400/15" />
                </div>
              </div>
              <div className="flex items-center gap-3">
                <span className="w-7 shrink-0 font-mono text-[10px] text-white/15">A2</span>
                <div className="flex flex-1 gap-1.5">
                  <span className="h-4 w-[58%] rounded-sm bg-emerald-500/[0.06]" />
                </div>
              </div>
            </div>
          </div>

          <div className="flex flex-col items-center justify-center gap-1.5 py-4">
            {Array.from({ length: 12 }).map((_, i) => (
              <span key={i} className="h-px w-2.5 bg-white/[0.08]" />
            ))}
          </div>
        </div>

        <div className="h-5 shrink-0 border-t border-white/[0.045] bg-white/[0.015]" />
      </div>

      {/* Vignette + centered custom studio card */}
      <div className="absolute inset-0 flex items-center justify-center bg-[radial-gradient(ellipse_52%_52%_at_50%_50%,rgba(13,13,16,0.92)_0%,rgba(13,13,16,0.62)_62%,rgba(13,13,16,0.38)_100%)] p-6">
        <div
          className={`flex w-full flex-col gap-4 rounded-xl border border-white/[0.08] bg-[#131318]/92 shadow-[0_24px_60px_rgba(0,0,0,0.65)] backdrop-blur-md select-text ${cardClassName}`}
        >
          {children}
        </div>
      </div>
    </div>
  );
}

/**
 * Custom full-viewport loading stage for the timeline editor: mirrors the editor's multi-pane studio
 * geometry so the swap from materializing -> opening -> live canvas feels seamless, with a sweeping
 * mini-timeline playhead and real loading stage readout.
 */
export function EditorLoader(props: EditorLoaderProps) {
  return (
    <EditorLoaderShell role="status" ariaLabel={stageStatusText(props.stage, props.timeline)}>
      <EditorLoaderCard {...props} bare />
    </EditorLoaderShell>
  );
}
