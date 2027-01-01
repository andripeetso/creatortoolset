import { useEffect, useState } from "react";
import { Link } from "react-router";
import type { Voice, VoicesView } from "@contracts/editor";
import type { Collection } from "@contracts/library";
import { spokenCopy, voiceWarnings } from "@contracts/voice-direction";
import { Button } from "@/components/ui/button";
import { useLibraryPlayback } from "@/lib/here";
import { delivery, type useNarration } from "./useNarration";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { VoiceFavorites } from "./VoiceFavorites";
import { listVoices } from "@/lib/editor";

const SELECT = "h-9 w-fit max-w-full rounded-md border border-zinc-500/30 bg-transparent px-2 text-sm";

function cloneStrengthNote(voice: Voice) {
  if (voice.category && voice.category !== "professional") return "This voice doesn’t support clone strength. Choose a professional clone trained on v4 to use it.";
  if (voice.v4Training === "fine_tuned" && voice.category === "professional")
    return "This voice supports clone strength. Higher strength follows the original recordings more closely.";
  if (voice.category === "professional" && voice.v4Training)
    return "This professional clone needs to finish v4 training before clone strength applies.";
  return "ElevenLabs hasn’t confirmed clone strength support for this voice.";
}

/**
 * New edit with nothing filmed: the script, the voice that says it (one of the person's ElevenLabs voices, their own
 * first, opening on the one used last) and where the picture comes from (a Media Library folder; with none chosen, the
 * picked style's B-roll folder, or all their B-roll).
 */
export function FromScript({
  narration, busy, onRecord,
  script,
  onScript,
  voice,
  onVoice,
  folders,
  broll,
  onBroll,
  styleFolder,
}: {
  narration: ReturnType<typeof useNarration>;
  busy: boolean;
  onRecord: (part?: number, retake?: boolean) => void;
  script: string;
  onScript: (text: string) => void;
  voice: string;
  onVoice: (id: string) => void;
  folders: Collection[];
  broll: string;
  onBroll: (id: string) => void;
  /** the B-roll folder of the editing style picked, if it names one: what the edit uses when no folder is chosen here */
  styleFolder: string | null;
}) {
  const [view, setView] = useState<VoicesView | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    listVoices().then(
      (v) => {
        if (!current) return;
        setView(v);
        // the voice used last, else the first of their own (one they made), else none: they choose
        if (!voice) onVoice(v.last ?? v.voices.find((x) => x.own)?.id ?? "");
      },
      (e) => current && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => { current = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const { parts, first, direction, setDirection, documentary, needsReview, overrides, recorded } = narration;
  const copy = documentary && !narration.limit ? spokenCopy(script) : null;
  const sample = first && "versionId" in first ? first : null;
  const firstPlay = useLibraryPlayback(sample?.libraryId, sample?.versionId);
  const selected = view?.voices.find((v) => v.id === voice);
  const preview = selected?.preview;
  const favorites = view?.favorites ?? [];
  const rest = view?.voices.filter(v => !favorites.some(f => f.id === v.id)) ?? [];
  const groups = [
    { label: "Favorites", voices: favorites },
    { label: "Your voices", voices: rest.filter(v => v.own) },
    { label: "ElevenLabs voices", voices: rest.filter(v => !v.own) },
  ];
  return (
    <section aria-label="Script and voice" className="flex flex-col gap-4">
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="edit-spoken">Script</Label>
        <Textarea id="edit-spoken" value={script} onChange={(e) => onScript(e.target.value)} rows={8} disabled={busy} placeholder="What the voice says" />
        {narration.limit && <p role="alert" className="text-sm text-amber-600">An edit holds up to 100,000 characters. Split this script into chapters before recording.</p>}
        {voiceWarnings(script).map(note => <p key={note} className="text-sm text-amber-600">{note}</p>)}
        {copy && copy.removed.length > 0 && (
          <details className="text-sm">
            <summary className="cursor-pointer">Review {copy.removed.length} possible headings or notes</summary>
            <p className="my-2">These lines would be left out of the recording.</p>
            <p className="mb-2 whitespace-pre-wrap text-xs">{copy.removed.join("\n")}</p>
            <Button type="button" size="sm" variant="outline" disabled={busy || !copy.text} onClick={() => onScript(copy.text)}>Use spoken text only</Button>
          </details>
        )}
        {!documentary && parts.length > 1 && (
          <details className="text-sm">
            <summary className="cursor-pointer">{parts.length} parts · {script.trim().length.toLocaleString()} characters · {narration.ready} recorded</summary>
            <ol className="mt-2 list-inside list-decimal space-y-1 text-xs text-zinc-500">
              {parts.map(({ text }, i) => <li key={i}>{text.slice(0, 56)}… ({text.length.toLocaleString()})</li>)}
            </ol>
          </details>
        )}
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="edit-voice">Voice</Label>
        {view?.notice && <p className="text-sm text-amber-600">{view.notice} Documentary pacing can still reuse matching takes from your last voice.</p>}
        {error ? (
          <p className="text-sm text-zinc-500">
            {error}
            {/Settings → API keys/.test(error) && (
              <>
                {" "}
                <Link to="/settings/keys#api-key-ELEVENLABS_API_KEY" className="underline">
                  Add key
                </Link>
              </>
            )}
          </p>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <select id="edit-voice" value={voice} disabled={!view || busy} onChange={(e) => onVoice(e.target.value)} className={SELECT}>
              {!voice && <option value="">{view ? "Choose a voice" : "Loading…"}</option>}
              {groups.filter(g => g.voices.length).map(g => (
                <optgroup key={g.label} label={g.label}>
                  {g.voices.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
                </optgroup>
              ))}
            </select>
            {preview && <audio key={preview} controls preload="none" src={preview} aria-label="Listen to this voice" className="h-9" />}
            {selected?.link && (
              <a href={selected.link} target="_blank" rel="noopener noreferrer" className="text-xs text-zinc-500 underline hover:text-zinc-900 dark:hover:text-zinc-100">
                Open on ElevenLabs
              </a>
            )}
            {view?.libraryUrl && (
              <a href={view.libraryUrl} target="_blank" rel="noopener noreferrer" className="text-xs text-zinc-500 underline hover:text-zinc-900 dark:hover:text-zinc-100">
                Browse Voice Library
              </a>
            )}
          </div>
        )}
      </div>
      {view && (
        <VoiceFavorites view={view} selected={selected} busy={busy} direction={direction} setDirection={setDirection}
          update={setView} onVoice={onVoice} />
      )}
      {view && (
        <fieldset disabled={busy} className="flex min-w-0 flex-col gap-2">
          <legend className="mb-2 text-sm font-medium">Delivery</legend>
          <div className="flex flex-wrap gap-3">
            <label className="flex items-center gap-2 text-sm">
              Stability
              <select id="voice-stability" className={SELECT} value={direction.stability ?? ""} onChange={e => setDirection({ ...direction, stability: e.target.value ? Number(e.target.value) : undefined })}>
                <option value="">Voice default</option>
                {direction.stability != null && ![0.35, 0.5, 0.7].includes(direction.stability) && <option value={direction.stability}>{direction.stability}</option>}
                <option value="0.35">More expressive</option>
                <option value="0.5">Balanced</option>
                <option value="0.7">Steadier</option>
              </select>
            </label>
            <label className="flex items-center gap-2 text-sm">
              Clone strength
              <select id="voice-clone-strength" aria-describedby={selected ? "clone-strength-note" : undefined} className={SELECT} value={direction.clone_strength ?? ""} onChange={e => setDirection({ ...direction, clone_strength: e.target.value ? Number(e.target.value) : undefined })}>
                <option value="">Voice default</option>
                {direction.clone_strength != null && ![0, 0.25, 0.5, 0.75, 1].includes(direction.clone_strength) &&
                  <option value={direction.clone_strength}>{direction.clone_strength * 100}%</option>}
                {[0, 0.25, 0.5, 0.75, 1].map(n => <option key={n} value={n}>{n * 100}%</option>)}
              </select>
            </label>
          </div>
          {selected && <p className="text-sm text-muted-foreground" id="clone-strength-note">{cloneStrengthNote(selected)}</p>}
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={narration.documentary} onChange={e => narration.setDocumentary(e.target.checked)} />
            Documentary pacing
          </label>
          {documentary && <>
            <p className="text-xs text-zinc-500">Keep the story in order and leave pauses intact. Skip automatic punch-ins. Matching takes in this workspace can be reused after reopening.</p>
            <label className="flex items-center gap-2 text-sm">
              <input id="script-reviewed" type="checkbox" disabled={!parts.length} checked={!needsReview} onChange={e => narration.setReviewed(e.target.checked ? script : undefined)} />
              I’ve reviewed the words to record
            </label>
            {parts.length > 0 && <details className="text-sm">
              <summary className="cursor-pointer">Direct each take · {parts.length} parts · {narration.ready} recorded</summary>
              {parts.map(({ text }, i) => {
                const take = recorded[i];
                const ready = take && "versionId" in take;
                return <div key={i} className="mt-3 space-y-2">
                  <p>Part {i + 1} · {text.length.toLocaleString()} characters</p>
                  <p className="max-h-28 overflow-auto whitespace-pre-wrap text-xs">{text}</p>
                  <select className={SELECT} aria-label={`Delivery for part ${i + 1}`} value={overrides[i] ?? "inherit"}
                    onChange={e => narration.setDelivery(i, e.target.value as keyof typeof delivery)}>
                    {Object.entries(delivery).map(([key, preset]) => <option key={key} value={key}>{preset.label}</option>)}
                  </select>
                  {ready && i > 0 && <TakePlayer versionId={take.versionId} libraryId={take.libraryId} part={i + 1} />}
                  <div className="flex flex-wrap gap-2">
                    {!ready && <Button type="button" size="sm" variant="outline" disabled={!voice || needsReview} onClick={() => onRecord(i)}>
                      {take ? "Check recording" : `Record part ${i + 1}`}
                    </Button>}
                    {(ready || narration.failed === i) && <Button type="button" size="sm" variant="outline" disabled={!voice || needsReview} onClick={() => onRecord(i, true)}>
                      Record again · part {i + 1} · uses credits
                    </Button>}
                  </div>
                </div>;
              })}
            </details>}
          </>}
          {narration.sample && (
            <>
              <p className="text-xs text-zinc-500">Recording uses ElevenLabs credits. Start reuses the opening and records the rest. {!documentary && "Keep this window open to reuse takes."}</p>
              {sample ? (
                <audio controls preload="none" key={sample.versionId} aria-label="Listen to the first take" {...firstPlay} />
              ) : (
                <Button className="w-fit" type="button" variant="outline" size="sm" disabled={!voice || busy || narration.queued || needsReview} onClick={() => onRecord()}>
                  {narration.queued ? "Edit queued" : first ? "Check recording" : `Record ${narration.sample.text.length < script.trim().length ? "opening" : "and listen"} · ${narration.sample.text.length.toLocaleString()} characters`}
                </Button>
              )}
            </>
          )}
        </fieldset>
      )}
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="edit-broll">B-roll folder</Label>
        <select id="edit-broll" value={broll} onChange={(e) => onBroll(e.target.value)} className={SELECT}>
          <option value="">{styleFolder ? (folders.find((c) => c.id === styleFolder)?.name ?? "The style's folder") : "All B-roll"}</option>
          {folders.filter((c) => c.id !== styleFolder).map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      </div>
    </section>
  );
}

function TakePlayer({ versionId, libraryId, part }: { versionId: string; libraryId: string; part: number }) {
  const play = useLibraryPlayback(libraryId, versionId);
  return <audio controls preload="none" aria-label={`Listen to part ${part}`} {...play} />;
}
