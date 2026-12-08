import { toast } from "sonner";
import { create } from "zustand";

/**
 * The screen recorder export currently rendering in this window, kept outside the editor so leaving `/record/<id>` (or
 * closing Review's zoom editor) lets it finish in the background and shows it in Activity and the top bar. One export
 * runs at a time because the Mac app holds a single `save-as` / transparent-video slot (`apps/mac Shell.swift`).
 * Nothing here is kept over a reload of the window.
 */
export interface ScreenExportJob {
  /** Route back to the recording being exported (e.g. `/record/<id>` or `/review/<id>`). */
  href: string;
  title: string;
  step: string;
  /** 0 to 100. */
  pct: number;
  /** Workspace this export was started in, if any. */
  workspace?: string | null;
}

interface ScreenExportState {
  job: ScreenExportJob | null;
  error: { href: string; message: string } | null;
}

export const useScreenExport = create<ScreenExportState>(() => ({ job: null, error: null }));

let active: AbortController | null = null;

/**
 * Runs a screen recording export in the background. Returns false if another export is already running.
 */
export function startScreenExport(
  meta: { href: string; title: string; workspace?: string | null },
  work: (progress: (step: string, pct: number) => void, signal: AbortSignal) => Promise<void>,
): boolean {
  if (active || useScreenExport.getState().job) return false;
  const ctl = new AbortController();
  active = ctl;
  useScreenExport.setState({ job: { ...meta, step: "Exporting", pct: 0 }, error: null });
  const progress = (step: string, pct: number) => {
    if (active !== ctl || ctl.signal.aborted) return;
    const clamped = Math.max(0, Math.min(100, Math.round(pct)));
    useScreenExport.setState((s) => (!s.job || (s.job.step === step && s.job.pct === clamped) ? s : { job: { ...s.job, step, pct: clamped } }));
  };
  void work(progress, ctl.signal)
    .catch((e: unknown) => {
      if (ctl.signal.aborted) return;
      const message = e instanceof Error ? e.message : String(e);
      useScreenExport.setState({ error: { href: meta.href, message } });
      if (typeof window !== "undefined" && window.location.pathname !== meta.href) {
        toast.error(`${meta.title}: ${message}`);
      }
    })
    .finally(() => {
      if (active !== ctl) return;
      active = null;
      useScreenExport.setState({ job: null });
    });
  return true;
}

/** Stops the running screen export, if any. */
export function stopScreenExport(): void {
  active?.abort();
}

/** Clears the stored export error (optionally only if it belongs to `href`). */
export function clearScreenExportError(href?: string): void {
  useScreenExport.setState((s) => (!s.error || (href && s.error.href !== href) ? s : { error: null }));
}
