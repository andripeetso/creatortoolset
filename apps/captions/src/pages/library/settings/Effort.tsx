import { useEffect, useState } from "react";
import { call } from "@/components/settings/StorageRows";
import type { SetupEstimate } from "@contracts/library-setup";
import type { WatchModel } from "@contracts/library";
import { cn } from "@/lib/utils";
import { ANALYSIS_DEFAULT, ANALYSIS_LEVELS, LIBRARY_WORDS, flagsOf, levelOf, type AnalysisLevel, type LibraryEstimate, type LibrarySettings, type LibrarySummary } from "@contracts/library";
import { Card, InfoTip, Row } from "@/components/settings/ui";
import { getEstimate } from "@/lib/library";

/** Analysis: Effort's six stops over the existing flags (UNIFIED-PRD §4.4). */
export function Effort({ library, save }: { library: LibrarySummary; save: (settings: Partial<LibrarySettings>) => Promise<unknown> }) {
  const level = levelOf(library.settings);
  return (
    <Card>
      <Row title={LIBRARY_WORDS.effort} tip={LIBRARY_WORDS.effortTips[level]} control={<EffortCost libraryId={library.id} level={level} />}>
        <EffortStops value={level} onPick={(l) => void save(flagsOf(l))} />
      </Row>
    </Card>
  );
}

/** Effort's six stops in a row (11-19 sign-off B7): the one control, in the setup and on the owner's settings page. */
export function EffortStops({ value, onPick }: { value: AnalysisLevel; onPick: (level: AnalysisLevel) => void }) {
  return (
    <div role="radiogroup" aria-label={LIBRARY_WORDS.effort} className="grid grid-cols-3 overflow-hidden rounded-lg border sm:grid-cols-6">
      {ANALYSIS_LEVELS.map((l) => (
        <button
          key={l.value}
          type="button"
          role="radio"
          aria-checked={value === l.value}
          title={l.value === ANALYSIS_DEFAULT ? LIBRARY_WORDS.recommended : undefined}
          onClick={() => onPick(l.value)}
          className={cn(
            "border-l px-1 py-1.5 text-xs outline-none first:border-l-0 focus-visible:ring-2 [&:nth-child(4)]:border-l-0 [&:nth-child(n+4)]:border-t sm:[&:nth-child(4)]:border-l sm:[&:nth-child(n+4)]:border-t-0 focus-visible:ring-inset focus-visible:ring-violet-600",
            value === l.value ? "bg-violet-600/10 font-semibold text-foreground" : "text-muted-foreground hover:bg-muted",
          )}
        >
          {l.label}
        </button>
      ))}
    </div>
  );
}

/**
 * "About $N" at the right of the Effort row (UNIFIED-PRD §3.1): what the footage not analyzed yet costs, from the
 * library's estimate. Hidden at Off (and while the estimate is not there).
 */
export function EffortCost({ libraryId, level }: { libraryId: string; level: AnalysisLevel }) {
  const [cost, setCost] = useState<LibraryEstimate["unanalyzed"] | null>(null);
  useEffect(() => {
    let live = true;
    setCost(null);
    getEstimate(libraryId, { clips: 0, bytes: 0 })
      .then((e) => live && setCost(e.unanalyzed ?? null))
      .catch(() => live && setCost(null));
    return () => {
      live = false;
    };
  }, [libraryId, level]);
  if (level === "off" || !cost) return null;
  const hours = cost.seconds / 3600;
  return (
    <span className="inline-flex items-center text-xs text-muted-foreground">
      {`About $${Math.round(hours * cost.hourUsd)}`}
      <InfoTip text={`Cost to analyze the ${Math.round(hours)} hours not analyzed yet at this effort. New footage costs about $${cost.hourUsd.toFixed(2)} an hour.`} label={LIBRARY_WORDS.effort} />
    </span>
  );
}

/** Setup's estimate follows the draft, including rapid changes while a previous request is pending. */
export function SetupCost({ libraryId, level, model, workspace }: {
  libraryId: string; level: AnalysisLevel; model: WatchModel; workspace: string | null;
}) {
  const [reply, setReply] = useState<{ key: string; estimate?: SetupEstimate["proposal"] }>();
  const key = JSON.stringify([libraryId, level, model, workspace]);
  useEffect(() => {
    if (level === "off") return;
    let live = true;
    const timer = setTimeout(() => {
      const params = new URLSearchParams({ clips: "0", bytes: "0", effort: level, watchModel: model });
      void call<SetupEstimate>(`/api/library/${libraryId}/estimate?${params}`, "GET", undefined, workspace)
        .then((e) => live && setReply({ key, estimate: e.proposal }), () => live && setReply({ key }));
    }, 200);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [key, level, model, libraryId, workspace]);
  if (level === "off") return <div>File details only. No automatic analysis charges.</div>;
  const estimate = reply?.key === key ? reply.estimate : undefined;
  const watching = flagsOf(level).timeline;
  return (
    <div className="space-y-1" aria-live="polite">
      <div>{watching ? "Transcripts, descriptions, picture search and video breakdown." : LIBRARY_WORDS.effortTips[level]}</div>
      <div>{reply?.key !== key ? "Estimating cost…" : estimate?.hourUsd === undefined
        ? "Estimate unavailable." : `About $${estimate.hourUsd.toFixed(2)} per hour of new footage at API rates.`}</div>
      {!!estimate?.existingSeconds && <div>{Math.ceil(estimate.existingSeconds / 60)} min already in the library still need analysis. Run those separately in Settings.</div>}
      {estimate?.needs.map((need) => <div key={need}>{need}</div>)}
      {!!estimate?.needs.length && <div>You can start indexing while these steps wait.</div>}
      {watching && <div>{(estimate?.watchModel ?? model) === "antigravity"
        ? "Antigravity uses pictures without sound."
        : "Gemini may receive a smaller video with sound, even if uploads are off."}</div>}
    </div>
  );
}
