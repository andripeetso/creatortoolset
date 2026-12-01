import { useEffect, useState } from "react";
import { RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  getObsidianFormat,
  resetObsidianFormat,
  saveObsidianFormat,
  SESSION_STATUSES,
  type ObsidianFormatResponse,
  type ObsidianFormatSettings,
  type ObsidianKind,
} from "@/lib/workshop";
import { frontmatterBlock } from "@/lib/workshop-markdown";
import { Card, LoadingRow, markSave, Notice, Row, saveFailed, Section } from "./ui";
import { msg } from "./helpers";

const KINDS: Array<{ id: ObsidianKind; label: string }> = [
  { id: "reel", label: "Reel" },
  { id: "carousel", label: "Carousel" },
  { id: "ad", label: "Ad" },
];

function previewFrontmatter(f: ObsidianFormatSettings): string {
  const lines: Array<[string, string]> = [];
  if (f.dateProperty.trim()) lines.push([f.dateProperty.trim(), "2026-11-30"]);
  if (f.detailsProperty.trim()) lines.push([f.detailsProperty.trim(), (f.details.reel ?? "").trim()]);
  if (f.statusProperty.trim()) lines.push([f.statusProperty.trim(), f.statuses.production.trim()]);
  if (f.mediaProperty.trim()) lines.push([f.mediaProperty.trim(), f.media.reel.trim()]);
  return lines.length ? frontmatterBlock(lines).trimEnd() : "";
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block min-w-0 flex-1 space-y-1">
      <span className="block text-xs font-medium text-foreground">{label}</span>
      {children}
      {hint && <span className="block text-[11px] text-muted-foreground">{hint}</span>}
    </label>
  );
}

/**
 * Settings → Content Workshop: Obsidian exports switch and optional custom frontmatter configuration.
 * Both switches start off; turning Custom frontmatter off preserves saved values until turned back on or reset.
 */
export function ObsidianSettings() {
  const [state, setState] = useState<ObsidianFormatResponse | null>(null);
  const [draft, setDraft] = useState<ObsidianFormatSettings | null>(null);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void getObsidianFormat().then(
      (res) => {
        if (!res || !res.format) return;
        setState(res);
        setDraft(res.format);
      },
      (e) => setError(msg(e)),
    );
  }, []);

  const toggle = (patch: { enabled?: boolean; customFrontmatter?: boolean }) => {
    if (!state) return;
    const prev = state;
    setState({ ...state, ...patch });
    void markSave(saveObsidianFormat(patch)).then(
      (res) => {
        setState(res);
        if (!dirty) setDraft(res.format);
        setError(null);
      },
      (e) => {
        setState(prev);
        saveFailed(msg(e));
      },
    );
  };

  const edit = (next: ObsidianFormatSettings) => {
    setDraft(next);
    setDirty(true);
    setError(null);
  };

  const saveFormat = () => {
    if (!draft) return;
    void markSave(saveObsidianFormat({ customFrontmatter: true, format: draft })).then(
      (res) => {
        setState(res);
        setDraft(res.format);
        setDirty(false);
        setError(null);
      },
      (e) => setError(msg(e)),
    );
  };

  const reset = () => {
    void markSave(resetObsidianFormat()).then(
      (res) => {
        setState(res);
        setDraft(res.format);
        setDirty(false);
        setError(null);
      },
      (e) => setError(msg(e)),
    );
  };

  const preview = draft ? previewFrontmatter(draft) : "";

  return (
    <Section title="Obsidian">
      <Card>
        {!state || !draft ? (
          error ? <div className="p-3"><Notice tone="error">{error}</Notice></div> : <LoadingRow />
        ) : (
          <>
            <Row
              id="obsidian-exports"
              title="Obsidian exports"
              description="Obsidian Markdown downloads and custom vault exports in the Content Workshop Export menu."
              control={<Switch checked={state.enabled} aria-label="Obsidian exports" onCheckedChange={(enabled) => toggle({ enabled })} />}
            />
            {state.enabled && (
              <Row
                id="obsidian-custom-frontmatter"
                title="Custom frontmatter"
                description="Custom YAML property names, media values and status values for exported notes and plugin sync."
                control={<Switch checked={state.customFrontmatter} aria-label="Custom frontmatter" onCheckedChange={(customFrontmatter) => toggle({ customFrontmatter })} />}
              />
            )}
            {state.enabled && state.customFrontmatter && (
              <div className="space-y-3 border-t border-border/50 px-3 py-3 sm:px-4">
                <p className="text-xs text-muted-foreground">
                  Applied to Obsidian Markdown, <code className="font-mono">{"{{frontmatter}}"}</code> in custom exports and plugin status sync. Leave a property name blank to omit it.
                </p>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <Field label="Date property">
                    <Input value={draft.dateProperty} onChange={(ev) => edit({ ...draft, dateProperty: ev.target.value })} placeholder="change" className="h-8 font-mono text-xs" />
                  </Field>
                  <Field label="Status property">
                    <Input value={draft.statusProperty} onChange={(ev) => edit({ ...draft, statusProperty: ev.target.value })} placeholder="status" className="h-8 font-mono text-xs" />
                  </Field>
                  <Field label="Media property">
                    <Input value={draft.mediaProperty} onChange={(ev) => edit({ ...draft, mediaProperty: ev.target.value })} placeholder="media" className="h-8 font-mono text-xs" />
                  </Field>
                  <Field label="Extra property" hint="Optional">
                    <Input value={draft.detailsProperty} onChange={(ev) => edit({ ...draft, detailsProperty: ev.target.value })} placeholder="details" className="h-8 font-mono text-xs" />
                  </Field>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  {KINDS.map((k) => (
                    <Field key={k.id} label={`${k.label} media value`}>
                      <Input value={draft.media[k.id]} onChange={(ev) => edit({ ...draft, media: { ...draft.media, [k.id]: ev.target.value } })} className="h-8 text-xs" />
                    </Field>
                  ))}
                </div>
                {draft.detailsProperty.trim() && (
                  <div className="grid grid-cols-3 gap-2">
                    {KINDS.map((k) => (
                      <Field key={k.id} label={`${k.label} ${draft.detailsProperty.trim()}`} hint="Optional">
                        <Input value={draft.details[k.id] ?? ""} onChange={(ev) => edit({ ...draft, details: { ...draft.details, [k.id]: ev.target.value } })} className="h-8 text-xs" />
                      </Field>
                    ))}
                  </div>
                )}
                <div className="space-y-1.5">
                  <span className="block text-xs font-medium text-foreground">Status values</span>
                  <div className="grid grid-cols-2 gap-2">
                    {SESSION_STATUSES.map((s) => (
                      <Field key={s.id} label={s.label}>
                        <Input value={draft.statuses[s.id]} onChange={(ev) => edit({ ...draft, statuses: { ...draft.statuses, [s.id]: ev.target.value } })} className="h-8 text-xs" />
                      </Field>
                    ))}
                  </div>
                </div>
                {preview && (
                  <div className="space-y-1">
                    <span className="block text-xs font-medium text-foreground">Preview (Reel · In Production)</span>
                    <pre className="overflow-x-auto rounded-md border border-border bg-muted/40 p-2 font-mono text-[11px] leading-relaxed text-foreground">{preview}</pre>
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <Button size="sm" onClick={saveFormat} disabled={!dirty}>
                    Save format
                  </Button>
                  <Button variant="ghost" size="sm" onClick={reset}>
                    <RotateCcw /> Reset to default
                  </Button>
                </div>
                {error && <Notice tone="error">{error}</Notice>}
              </div>
            )}
          </>
        )}
      </Card>
    </Section>
  );
}
