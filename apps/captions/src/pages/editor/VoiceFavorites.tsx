import { useEffect, useRef, useState } from "react";
import type { Voice, VoicesView } from "@contracts/editor";
import type { VoiceDirection } from "@contracts/voice-direction";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { favoriteVoice, listVoices } from "@/lib/editor";
import { Star } from "lucide-react";

export function VoiceFavorites({ view, selected, busy, update, onVoice, direction, setDirection }: {
  view: VoicesView;
  selected?: Voice;
  busy: boolean;
  update: (v: VoicesView) => void;
  onVoice: (id: string) => void;
  direction: VoiceDirection;
  setDirection: (v: VoiceDirection) => void;
}) {
  const saved = view.favorites?.find(v => v.id === selected?.id);
  const [notes, setNotes] = useState("");
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<VoicesView>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const request = useRef(0);
  useEffect(() => () => { request.current++; }, []);
  useEffect(() => { setNotes(saved?.notes ?? ""); }, [saved, selected?.id]);

  async function run<T>(fn: () => Promise<T>, apply: (value: T) => void) {
    const id = ++request.current;
    setError("");
    setPending(true);
    try {
      const value = await fn();
      if (id === request.current) apply(value);
    } catch (e) {
      if (id === request.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (id === request.current) setPending(false);
    }
  }
  function save(v: Voice, favorite: boolean, details = false) {
    const name = view.favorites?.find(f => f.id === v.id)?.name ?? v.name;
    void run(() => favoriteVoice({ id: v.id, name, favorite,
      ...(details ? { notes, stability: direction.stability ?? null, clone_strength: direction.clone_strength ?? null } : {}) }),
      ({ favorites }) => update({ ...view, favorites,
        voices: view.voices.some(x => x.id === v.id) ? view.voices : [...view.voices, v] }));
  }
  const search = (page = 0) => run(() => listVoices(query.trim(), page), setResults);
  return (
    <fieldset disabled={busy || pending} className="flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {selected && <Button type="button" size="sm" variant="outline" onClick={() => save(selected, !saved, !saved)}>
          <Star aria-hidden="true" fill={saved ? "currentColor" : "none"} />{saved ? "Remove favorite" : "Add favorite"}
        </Button>}
        {saved?.clone_strength != null && saved.clone_strength !== direction.clone_strength &&
          <Button type="button" size="sm" variant="outline" onClick={() => setDirection({ ...direction, clone_strength: saved.clone_strength })}>
            Use saved clone strength ({saved.clone_strength})
          </Button>}
        {saved?.stability != null && saved.stability !== direction.stability &&
          <Button type="button" size="sm" variant="outline" onClick={() => setDirection({ ...direction, stability: saved.stability })}>
            Use saved stability ({saved.stability})
          </Button>}
      </div>
      {saved && selected && (
        <details className="text-sm">
          <summary>Voice notes and settings</summary>
          <Textarea rows={2} aria-label="Voice notes" value={notes} onChange={e => setNotes(e.target.value)} className="my-2" />
          <Button type="button" size="sm" variant="outline" onClick={() => save(selected, true, true)}
            disabled={notes.trim() === (saved.notes ?? "") && direction.stability === saved.stability && direction.clone_strength === saved.clone_strength}>Save notes and settings</Button>
        </details>
      )}
      <details className="text-sm">
        <summary>Search ElevenLabs</summary>
        <div className="my-2 flex gap-2">
          <Input aria-label="Search voices" value={query} onChange={e => { setQuery(e.target.value); setResults(undefined); }}
            onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); if (query.trim()) void search(); } }} />
          <Button type="button" size="sm" variant="outline" disabled={!query.trim()} onClick={() => void search()}>Search</Button>
        </div>
        {results && !results.voices.length && <p>No voices found</p>}
        {results?.voices.map(v => {
          const kept = view.favorites?.some(f => f.id === v.id);
          return <div key={v.id} className="flex flex-wrap items-center gap-2 py-1">
            <Button type="button" size="sm" variant="outline" onClick={() => {
              if (!view.voices.some(x => x.id === v.id)) update({ ...view, voices: [...view.voices, v] });
              onVoice(v.id);
            }}>{v.name}</Button>
            {v.preview && <audio controls preload="none" src={v.preview} aria-label={`Listen to ${v.name}`} className="h-9" />}
            <Button type="button" size="sm" variant="ghost" aria-label={`${kept ? "Remove" : "Favorite"} ${v.name}`}
              onClick={() => save(v, !kept)}><Star aria-hidden="true" fill={kept ? "currentColor" : "none"} /></Button>
          </div>;
        })}
        {results?.nextPage !== undefined &&
          <Button type="button" variant="outline" size="sm" onClick={() => void search(results.nextPage)}>More voices</Button>}
      </details>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </fieldset>
  );
}
