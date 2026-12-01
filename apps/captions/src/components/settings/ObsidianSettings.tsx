import { useEffect, useState } from "react";
import { RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import {
  getObsidianFormat,
  resetObsidianFormat,
  saveObsidianFormat,
  SESSION_STATUSES,
  type ObsidianFormatResponse,
  type ObsidianFormatSettings,
  type ObsidianKind,
} from "@/lib/workshop";
import { Card, LoadingRow, markSave, Notice, Row, saveFailed, Section } from "./ui";
import { msg } from "./helpers";

const KINDS: Array<{ id: ObsidianKind; label: string }> = [
  { id: "reel", label: "Reel" },
  { id: "carousel", label: "Carousel" },
  { id: "ad", label: "Ad" },
];

/** One label beside its value: Workshop word on the left, the vault's word on the right. */
function ValueRow({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <label className="contents">
      <span className="truncate text-xs text-muted-foreground">{label}</span>
      <Input value={value} onChange={(ev) => onChange(ev.target.value)} required aria-label={label} className="h-7 text-xs" />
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
                description="The frontmatter at the top of each exported and synced note."
                control={<Switch checked={state.customFrontmatter} aria-label="Custom frontmatter" onCheckedChange={(customFrontmatter) => toggle({ customFrontmatter })} />}
              />
            )}
            {state.enabled && state.customFrontmatter && (
              <form
                className="space-y-3 border-t border-border/50 px-3 py-3 sm:px-4"
                onSubmit={(ev) => {
                  ev.preventDefault();
                  saveFormat();
                }}
              >
                <div className="space-y-1">
                  <Textarea
                    value={draft.template}
                    onChange={(ev) => edit({ ...draft, template: ev.target.value })}
                    rows={Math.max(3, draft.template.split("\n").length + 1)}
                    spellCheck={false}
                    required
                    aria-label="Frontmatter"
                    className="font-mono text-xs"
                  />
                  <p className="text-[11px] text-muted-foreground">
                    <code className="font-mono">{"{{date}}"}</code>, <code className="font-mono">{"{{status}}"}</code> and <code className="font-mono">{"{{media}}"}</code> are filled in for each note.
                  </p>
                </div>
                <div className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
                  <div className="grid grid-cols-[7rem_1fr] items-center gap-x-2 gap-y-1">
                    <span className="col-span-2 text-xs font-medium text-foreground">{"{{status}}"}</span>
                    {SESSION_STATUSES.map((s) => (
                      <ValueRow key={s.id} label={s.label} value={draft.statuses[s.id]} onChange={(v) => edit({ ...draft, statuses: { ...draft.statuses, [s.id]: v } })} />
                    ))}
                  </div>
                  <div className="grid grid-cols-[7rem_1fr] content-start items-center gap-x-2 gap-y-1">
                    <span className="col-span-2 text-xs font-medium text-foreground">{"{{media}}"}</span>
                    {KINDS.map((k) => (
                      <ValueRow key={k.id} label={k.label} value={draft.media[k.id]} onChange={(v) => edit({ ...draft, media: { ...draft.media, [k.id]: v } })} />
                    ))}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="submit" size="sm">
                    Save
                  </Button>
                  <Button type="button" variant="ghost" size="sm" onClick={reset}>
                    <RotateCcw /> Reset to default
                  </Button>
                </div>
                {error && <Notice tone="error">{error}</Notice>}
              </form>
            )}
          </>
        )}
      </Card>
    </Section>
  );
}
