import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { AlertCircle, Check, CircleOff, Clock } from "lucide-react";
import { LIBRARY_WORDS, MADE_KINDS, makesProxies, type LibraryMade, type LibrarySettings, type LibrarySummary } from "@contracts/library";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Card, ErrorRow, LoadingRow, Row, Section } from "@/components/settings/ui";
import { confirmDialog } from "@/lib/dialogs";
import { aboutTime, aboutUsd } from "@/components/LibraryProcessing";
import { getMade, makeMissing, retryFailed, stopMade } from "@/lib/library";
import { useMe } from "@/lib/auth";
import { useWorkspace } from "@/lib/workspace";
import { faceBlurOn } from "../face-blur";
import { cn } from "@/lib/utils";

const n = (x: number) => x.toLocaleString();
const files = (x: number) => `${n(x)} ${x === 1 ? "file" : "files"}`;
const LOAD_FAILED = "Could not load what's made";

/**
 * What making the missing costs, in words: money for a paid key or an AI key, the API-price worth of an AI provider
 * sign-in's usage (counted toward its plan), free with the time it takes on the person's own machines.
 */
export function costWords(m: Pick<LibraryMade, "cost" | "usd" | "minutes" | "where" | "needs">): string {
  if (m.needs) return m.needs;
  const time = m.minutes ? aboutTime(m.minutes * 60) : "";
  if (m.cost === "free") return ["free", time].filter(Boolean).join(", ");
  const money =
    m.usd === undefined ? (m.cost === "paid" ? "paid" : "uses tokens") : m.where === "the AI provider sign-in" ? `${aboutUsd(m.usd)} of plan usage` : aboutUsd(m.usd);
  return [money, time].filter(Boolean).join(", ");
}

/** What a kind runs on: "Deepgram nova-3 on Deepgram", "FFmpeg on Studio Mac". */
export const engineLine = (m: Pick<LibraryMade, "engine" | "where">) => (m.engine ? `${m.engine}${m.where ? ` on ${m.where}` : ""}` : "");

/** Beside the count: how many of the missing and queued are B-roll, and the files this kind skips. */
export function missingWhy(m: Pick<LibraryMade, "broll" | "skipped">): string {
  const broll = m.broll ? `${n(m.broll)} of them B-roll` : "";
  return [broll, m.skipped ? `${files(m.skipped.n)} skipped: ${m.skipped.why}` : ""].filter(Boolean).join(" · ");
}

/** What Make for the missing does, before it is pressed. */
export const makeWhat = (m: Pick<LibraryMade, "missing" | "where">) =>
  `queues ${n(m.missing)} ${m.missing === 1 ? "job" : "jobs"}${m.where ? ` that run on ${m.where}` : ""}, and Cancel takes off the ones still waiting`;

/**
 * The Make confirm's one sentence: what runs it and where, what it costs, what pressing does. The place is said once:
 * the engine names it, so the jobs don't again. A blur has no job to cancel: it says what waits.
 */
export function makeBody(m: LibraryMade): string {
  const runs = engineLine(m);
  const what = m.kind === "blur" ? "each file plays only on its own computer until its blurred copy is made" : makeWhat(runs ? { missing: m.missing } : m);
  return `${[runs, costWords(m), what].filter(Boolean).join(", ")}.`.replace(/^./, (c) => c.toUpperCase());
}

type Tone = "done" | "queued" | "waiting" | "failed" | "off";
/**
 * A kind's state at a glance: failed (Retry), waiting (amber: blocked, stopped, or missing), queued (neutral: in
 * progress), off for new files with what is missing, done. `on`: its switch for new files; `auto`: sorted by itself,
 * so it has no Make.
 */
export function stateOf(m: LibraryMade, on: boolean, auto = false): { tone: Tone; text: string } {
  if (!on) return { tone: "off", text: m.missing ? `Off · ${n(m.missing)} missing` : "Off" };
  if (m.failed) return { tone: "failed", text: `${files(m.failed)} failed` };
  if (m.stopped) return { tone: "waiting", text: `${files(m.stopped)} stopped` };
  if (m.queued) {
    if (m.by) return { tone: "queued", text: `${files(m.queued)} queued for ${m.by}` };
    if (m.why) return { tone: "waiting", text: `${files(m.queued)} waiting: ${m.why}` };
    return { tone: "queued", text: `${files(m.queued)} queued` };
  }
  if (m.needs && m.missing) return { tone: "waiting", text: m.needs };
  if (m.missing) return { tone: "waiting", text: auto ? `${n(m.missing)} not sorted yet` : `${n(m.missing)} missing` };
  return { tone: m.have ? "done" : "off", text: m.have ? "Done" : "No files of this kind" };
}

/** A kind's switch for new files, on unless turned off (a kind with none is always made); proxies and blurred copies as the Proxy workflow section reads them. */
const onFor = (k: (typeof MADE_KINDS)[number], library: LibrarySummary) =>
  k.kind === "proxy" ? makesProxies(library.settings) : k.kind === "blur" ? !!library.settings.blurFaces : k.setting ? library.settings[k.setting] !== false : true;

/**
 * The library's health at a glance (the status button): red when a kind failed, amber when one waits or is not made,
 * else green. Off kinds, and the ones sorted by themselves (nothing to press), count for nothing.
 */
export function healthOf(made: LibraryMade[], library: LibrarySummary): "done" | "waiting" | "failed" {
  const tones = made.flatMap((m) => {
    const k = MADE_KINDS.find((x) => x.kind === m.kind);
    return k && !k.auto ? [stateOf(m, onFor(k, library)).tone] : [];
  });
  return tones.includes("failed") ? "failed" : tones.includes("waiting") || tones.includes("queued") ? "waiting" : "done";
}

const ICON = { done: Check, queued: Clock, waiting: Clock, failed: AlertCircle, off: CircleOff } as const;
const COLOR = {
  done: "text-emerald-700 dark:text-emerald-400",
  queued: "text-muted-foreground",
  waiting: "text-amber-700 dark:text-amber-400",
  failed: "text-red-600 dark:text-red-400",
  off: "text-muted-foreground",
} as const;

function State({ tone, text, rest }: { tone: Tone; text: string; rest: string }) {
  const Icon = ICON[tone];
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1.5 text-xs">
      <Icon aria-hidden className={cn("size-3.5 shrink-0", COLOR[tone])} />
      <span className="min-w-0 break-words">
        <span className={cn("font-medium", COLOR[tone])}>{text}</span>
        {rest && <span className="text-muted-foreground"> · {rest}</span>}
      </span>
    </span>
  );
}

/**
 * What's made, in Library status: one row per kind the library makes for its files, its state (done, waiting and why,
 * failed with Retry, off), how many have it, what it costs, and the work on the files already here: Make for the missing
 * (a confirm first when it costs), Retry, Cancel, and for Transcripts whether Make takes B-roll too (`onBroll`). What is
 * made for new files is set in Settings (`MadeSwitches`), which `onSettings` opens. Blurred copies shows only with Face
 * Blur on in the window's workspace or in a library that blurs already.
 */
export function Made({ library, onSettings, onBroll }: { library: LibrarySummary; onSettings?: () => void; onBroll?: (on: boolean) => Promise<unknown> }) {
  const me = useMe();
  const blurHere = useWorkspace((st) => faceBlurOn(me, st.pluginsOff, st.currentProjectId));
  const blurs = blurHere || !!library.settings.blurFaces;
  const [made, setMade] = useState<LibraryMade[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(() => {
    setError(null);
    return getMade(library.id).then(setMade, () => setError(LOAD_FAILED));
  }, [library.id]);
  useEffect(() => {
    let live = true;
    getMade(library.id).then(
      (m) => live && setMade(m),
      () => live && setError(LOAD_FAILED),
    );
    return () => {
      live = false;
    };
  }, [library.id]);

  const run = async (kind: string, what: string, go: () => Promise<unknown>) => {
    setBusy(kind);
    try {
      await go();
      await load();
    } catch {
      setError(`Could not ${what}`);
    } finally {
      setBusy(null);
    }
  };
  const make = async (m: LibraryMade, label: string) => {
    if (!(await confirmDialog({ title: `Make ${label.toLowerCase()} for ${files(m.missing)}`, body: makeBody(m), ok: `Make ${n(m.missing)}` }))) return;
    await run(`make-${m.kind}`, `make ${label.toLowerCase()}`, () => makeMissing(library.id, m.kind));
  };

  const link = onSettings ? (
    <Button variant="link" size="sm" className="h-auto p-0 text-xs" onClick={onSettings}>
      Library settings
    </Button>
  ) : undefined;
  return (
    <Section title={LIBRARY_WORDS.madeTitle} action={link}>
      <Card>
        {error && <ErrorRow title={error} retry={() => void load()} />}
        {!made && !error && <LoadingRow />}
        {made?.map((m) => {
          const k = MADE_KINDS.find((x) => x.kind === m.kind);
          if (!k || (k.kind === "blur" && !blurs)) return null;
          const on = onFor(k, library);
          const blur = k.kind === "blur";
          const state = stateOf(m, on, k.auto);
          const total = m.have + m.missing + m.queued + (m.failed ?? 0) + (m.stopped ?? 0);
          const rest = total && state.tone !== "done" ? `${n(m.have)} of ${n(total)} made` : "";
          const runs = engineLine(m);
          // off: stopped or failed jobs are not wanted (no Retry); proxies and blurred copies off are not made at all (no Make)
          const retry = on && !!(m.failed || m.stopped);
          const makes = m.missing > 0 && !k.auto && (on || (k.kind !== "proxy" && !blur));
          // Include B-roll, the Transcripts row's one switch: off, Make leaves clips sorted as B-roll out and the queued ones stop (made.ts).
          // While its save runs it shows the value being saved (busy "broll-true"/"broll-false"), and the B-roll count beside it instead of a line of its own
          const broll = k.kind === "transcribe" && onBroll ? (busy?.startsWith("broll-") ? busy === "broll-true" : library.settings.transcribeBroll !== false) : undefined;
          const why = missingWhy(broll === undefined ? m : { ...m, broll: undefined });
          return (
            <Row
              key={m.kind}
              title={k.label}
              description={k.about}
              status={
                <span className="flex flex-col gap-0.5">
                  <State tone={state.tone} text={state.text} rest={rest} />
                  {runs && <span>{`${runs}${m.missing && !k.auto && (!m.needs || !on) ? ` · ${costWords(m)}` : ""}`}</span>}
                  {why && <span>{why}</span>}
                </span>
              }
            >
              {(retry || (m.queued > 0 && ((m.why && m.href) || (!k.auto && !k.ready && !blur))) || makes || broll !== undefined) && (
                <span className="flex flex-wrap items-center gap-2">
                  {retry && (
                    <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => void run(`retry-${m.kind}`, "retry", () => retryFailed(library.id, m.kind))}>
                      {busy === `retry-${m.kind}` ? "Queueing" : "Retry"}
                    </Button>
                  )}
                  {m.queued > 0 && m.why && m.href && (
                    <Button variant="outline" size="sm" asChild>
                      <Link to={m.href}>Open settings</Link>
                    </Button>
                  )}
                  {/* a blur has no job here to cancel: Face Blur's own Stop holds it (Settings → Face Blur) */}
                  {m.queued > 0 && !k.auto && !k.ready && !blur && (
                    <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => void run(`cancel-${m.kind}`, "cancel", () => stopMade(library.id, m.kind))}>
                      {busy === `cancel-${m.kind}` ? "Canceling" : "Cancel"}
                    </Button>
                  )}
                  {makes && (
                    <Button variant="outline" size="sm" title={makeWhat(m).replace(/^./, (c) => c.toUpperCase())} disabled={busy !== null || !!m.needs} onClick={() => void make(m, k.label)}>
                      {busy === `make-${m.kind}` ? "Queueing" : `Make ${n(m.missing)} missing`}
                    </Button>
                  )}
                  {broll !== undefined && (
                    <label className="ml-2 flex items-center gap-2 text-sm">
                      <Switch aria-label="Include B-roll" checked={broll} disabled={busy !== null} onCheckedChange={(v) => void run(`broll-${v}`, v ? "include B-roll" : "skip B-roll", () => onBroll!(v))} />
                      Include B-roll
                      {!!m.broll && <span className="text-muted-foreground">{n(m.broll)}</span>}
                    </label>
                  )}
                </span>
              )}
            </Row>
          );
        })}
      </Card>
    </Section>
  );
}

/**
 * What's made, in Settings → Media Library: what is made for each new file, one switch per kind. Proxies and blurred
 * copies are Proxy workflow's switches, and the state and the work on the files already here are Library status's (`Made`).
 */
export function MadeSwitches({ library, save }: { library: LibrarySummary; save: (s: Partial<LibrarySettings>) => Promise<unknown> }) {
  return (
    <Section title={LIBRARY_WORDS.madeTitle}>
      <Card>
        {MADE_KINDS.filter((k) => k.setting && k.kind !== "proxy").map((k) => (
          <Row
            key={k.kind}
            title={k.label}
            description={k.about}
            control={
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                New files
                <Switch aria-label={`${k.label} for new files`} checked={onFor(k, library)} onCheckedChange={(v) => void save({ [k.setting!]: v })} />
              </label>
            }
          />
        ))}
      </Card>
    </Section>
  );
}
