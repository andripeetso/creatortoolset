import { useEffect, useRef, useState } from "react";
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

/** The values a note fills in: the token, its chip, and the sample the preview shows. */
const TOKENS = [
  { token: "{{date}}", label: "Date" },
  { token: "{{status}}", label: "Status" },
  { token: "{{media}}", label: "Media" },
  { token: "{{title}}", label: "Title" },
] as const;
const TOKEN_RE = /(\{\{(?:date|status|media|title)\}\})/g;

/** The template as one note would get it: a reel being filmed, saved today. */
function previewOf(f: ObsidianFormatSettings): string {
  const sample: Record<string, string> = {
    "{{date}}": new Date().toISOString().slice(0, 10),
    "{{status}}": f.statuses.production,
    "{{media}}": f.media.reel,
    "{{title}}": "Morning routine",
  };
  return `---\n${f.template.replace(TOKEN_RE, (t) => sample[t] ?? t)}\n---`;
}

/** The template field: values go in by click (at the cursor) or by drag, and show as marked chips in the text. */
function TemplateField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const insert = (token: string) => {
    const el = ref.current;
    const at = el ? el.selectionStart : value.length;
    const end = el ? el.selectionEnd : value.length;
    onChange(value.slice(0, at) + token + value.slice(end));
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(at + token.length, at + token.length);
    });
  };
  // the same box metrics on both layers, so the marks sit under the typed text
  const box = "px-3 py-2 font-mono text-xs md:text-xs leading-5 whitespace-pre-wrap break-words";
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        {TOKENS.map((t) => (
          <button
            key={t.token}
            type="button"
            draggable
            onDragStart={(ev) => ev.dataTransfer.setData("text/plain", t.token)}
            onClick={() => insert(t.token)}
            title={`Insert ${t.token}`}
            className="cursor-grab rounded-full border border-violet-500/30 bg-violet-500/10 px-2 py-0.5 text-[11px] font-medium text-violet-700 hover:bg-violet-500/20 dark:text-violet-300 active:cursor-grabbing"
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className="relative rounded-md bg-background dark:bg-input/30">
        <div aria-hidden className={`pointer-events-none absolute inset-0 overflow-hidden rounded-md border border-transparent text-foreground ${box}`}>
          {value.split(TOKEN_RE).map((part, i) =>
            i % 2 ? (
              <span key={i} className="rounded-sm bg-violet-500/15 text-violet-700 dark:text-violet-300">
                {part}
              </span>
            ) : (
              part
            ),
          )}
          {"\n"}
        </div>
        <Textarea
          ref={ref}
          value={value}
          onChange={(ev) => onChange(ev.target.value)}
          rows={value.split("\n").length + 1}
          spellCheck={false}
          required
          aria-label="Frontmatter"
          className={`relative resize-none overflow-hidden bg-transparent text-transparent caret-foreground dark:bg-transparent ${box}`}
        />
      </div>
    </div>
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
                <TemplateField value={draft.template} onChange={(template) => edit({ ...draft, template })} />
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
                <div className="space-y-1">
                  <span className="block text-xs font-medium text-foreground">Preview</span>
                  <pre className="overflow-x-auto rounded-md border border-border bg-muted/40 px-3 py-2 font-mono text-xs leading-5 text-foreground">{previewOf(draft)}</pre>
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
