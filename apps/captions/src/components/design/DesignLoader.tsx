import type { Design } from "@contracts/design";
import { fmtBytes } from "@/lib/exports";

/** A miniature canvas that doesn't need to fetch or decode any of the design's pictures. */
function MiniCanvas() {
  return (
    <svg aria-hidden="true" viewBox="0 0 208 80" className="h-20 w-full">
      <g className="motion-safe:animate-pulse">
        <rect x="12" y="12" width="44" height="56" rx="3" fill="#25325f" />
        <circle cx="41" cy="26" r="6" fill="#c4b5fd" />
        <path d="M16 49V38L26 29L39 42L46 36L52 42V49Z" fill="#818cf8" />
        <path d="M18 55H43M18 60H34" stroke="#c7d2fe" strokeWidth="2" strokeLinecap="round" />
      </g>
      <rect x="80" y="10" width="48" height="60" fill="#bae6fd" />
      <path d="M86 19H116M86 25H106" stroke="#075985" strokeWidth="4" strokeLinecap="round" />
      <circle cx="116" cy="42" r="7" fill="#fb923c" />
      <path d="M80 50Q94 36 108 51T128 54V70H80Z" fill="#38bdf8" />
      <path d="M80 61Q94 67 107 56T128 50V70H80Z" fill="#0369a1" />
      <g fill="#131318" stroke="#38bdf8" strokeWidth="1.5">
        <rect x="76" y="6" width="56" height="68" fill="none" />
        <rect x="73" y="3" width="6" height="6" />
        <rect x="129" y="3" width="6" height="6" />
        <rect x="73" y="71" width="6" height="6" />
        <rect x="129" y="71" width="6" height="6" />
      </g>
      <g className="motion-safe:animate-pulse [animation-delay:-1s]">
        <rect x="152" y="12" width="44" height="56" rx="3" fill="#134e4a" />
        <circle cx="169" cy="33" r="11" fill="#2dd4bf" />
        <circle cx="179" cy="35" r="10" fill="none" stroke="#a7f3d0" strokeWidth="2" />
        <path d="M159 53H187M159 59H177" stroke="#99f6e4" strokeWidth="2" strokeLinecap="round" />
      </g>
    </svg>
  );
}

export function DesignLoader({ design, status }: { design?: Design | null; status: string }) {
  const frames = design?.native?.frames.length ?? design?.pages.filter((page) => !page.loose).length;
  const bytes = design?.native?.size;
  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={status}
      className="flex min-h-0 w-full flex-1 items-center justify-center bg-[#f5f5f5] bg-[radial-gradient(circle,rgba(128,128,140,0.18)_1px,transparent_1px)] [background-size:18px_18px] p-4 dark:bg-[#1e1e1e]"
    >
      <div className="flex w-full min-w-0 max-w-[336px] flex-col gap-3 rounded-xl border border-white/[0.08] bg-[#131318] px-5 py-4 text-white shadow-2xl">
        <MiniCanvas />
        <div className="flex items-center justify-between gap-2">
          <span className="truncate text-[13px] font-medium">{design?.name || "Designer"}</span>
          {!!frames && <span className="shrink-0 rounded bg-white/[0.06] px-1.5 py-0.5 text-[11px] text-white/80">
            {frames} {frames === 1 ? "frame" : "frames"}
          </span>}
        </div>
        <div className="flex items-center gap-2 text-xs text-white/80">
          <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-sky-400 motion-safe:animate-pulse" />
          <span className="truncate">{status}</span>
          {bytes != null && bytes >= 1e6 && <span className="ml-auto shrink-0 font-mono text-[11px] text-white/65">{fmtBytes(bytes)}</span>}
        </div>
        <div aria-hidden="true" className="relative h-0.5 overflow-hidden rounded-full bg-white/[0.07]">
          <div className="editor-loader-sweep absolute inset-y-0 w-1/3 rounded-full bg-gradient-to-r from-transparent via-sky-400 to-violet-400" />
        </div>
      </div>
    </div>
  );
}
