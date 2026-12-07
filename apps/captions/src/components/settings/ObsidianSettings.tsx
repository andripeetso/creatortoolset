import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { localDay } from "@/components/workshop/ExportMarkdown";
import {
  DOC_KINDS,
  getObsidianFormat,
  resetObsidianFormat,
  saveObsidianFormat,
  SESSION_STATUSES,
  type ObsidianFormatResponse,
  type ObsidianFormatSettings,
} from "@/lib/workshop";
import { fillFrontmatter, formatDay, FRONTMATTER_VALUES, type FrontmatterValue } from "@/lib/workshop-markdown";
import { Card, LoadingRow, markSave, Notice, Row, saveFailed, Section } from "./ui";
import { msg } from "./helpers";

/** The chip of each value a note fills in. */
const VALUE_LABEL: Record<FrontmatterValue, string> = {
  date: "Date",
  created: "Created",
  status: "Status",
  media: "Media",
  title: "Title",
  workspace: "Workspace",
  hook: "Hook",
  caption: "Post description",
  words: "Words",
};
const TOKEN_RE = new RegExp(`(\\{\\{(?:${FRONTMATTER_VALUES.join("|")})\\}\\})`, "g");
const DATE_FORMATS = ["YYYY-MM-DD", "DD.MM.YYYY", "DD/MM/YYYY", "MM/DD/YYYY", "D MMMM YYYY", "MMM D, YYYY"];

/** One label beside its value: Workshop word on the left, the vault's word on the right. */
function ValueRow({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <label className="contents">
      <span className="truncate text-xs text-muted-foreground">{label}</span>
      <Input value={value} onChange={(ev) => onChange(ev.target.value)} aria-label={label} className="h-7 text-xs" />
    </label>
  );
}

/** The template as one note would get it: a reel being filmed, saved today. */
function previewOf(f: ObsidianFormatSettings): string {
  const today = formatDay(localDay(), f.dateFormat);
  const sample: Record<FrontmatterValue, string> = {
    date: today,
    created: today,
    status: f.statuses.production,
    media: f.media.reel,
    title: "Morning routine",
    workspace: "Tiny Acrobatics",
    hook: "Three stretches before breakfast",
    caption: "Three stretches before breakfast. Save it for tomorrow morning.",
    words: "142",
  };
  return `---\n${fillFrontmatter(f.template, sample)}\n---`;
}

const CHIP = "bg-violet-500/10 text-[11px] font-medium text-violet-700 hover:bg-violet-500/20 dark:text-violet-300";

/**
 * The template field: values go in by click (at the cursor) or by drag, and show marked in the text. A value with
 * something to set (`options`) opens it from the arrow on its chip.
 */
function TemplateField({ value, onChange, options }: { value: string; onChange: (v: string) => void; options: Partial<Record<FrontmatterValue, { title: string; body: ReactNode }>> }) {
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
  // the same box metrics on both layers, so the marks sit under the typed text; the marks set the height, so a wrapped line grows the box
  const box = "px-3 py-2 font-mono text-xs md:text-xs leading-5 whitespace-pre-wrap break-words";
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        {FRONTMATTER_VALUES.map((name) => {
          const token = `{{${name}}}`;
          const opts = options[name];
          return (
            <span key={name} className="inline-flex items-stretch overflow-hidden rounded-full border border-violet-500/30">
              <button
                type="button"
                draggable
                onDragStart={(ev) => ev.dataTransfer.setData("text/plain", token)}
                onClick={() => insert(token)}
                title={`Insert ${token}`}
                className={`cursor-grab py-0.5 pl-2 active:cursor-grabbing ${opts ? "pr-1.5" : "pr-2"} ${CHIP}`}
              >
                {VALUE_LABEL[name]}
              </button>
              {opts && (
                <Popover>
                  <PopoverTrigger asChild>
                    <button type="button" aria-label={opts.title} title={opts.title} className={`border-l border-violet-500/30 pl-1 pr-1.5 ${CHIP}`}>
                      <ChevronDown className="size-3" />
                    </button>
                  </PopoverTrigger>
                  <PopoverContent align="start" className="w-80 space-y-2 p-3">
                    <div className="text-xs font-medium text-foreground">{opts.title}</div>
                    {opts.body}
                  </PopoverContent>
                </Popover>
              )}
            </span>
          );
        })}
      </div>
      <div className="relative rounded-md bg-background dark:bg-input/30">
        <div aria-hidden className={`pointer-events-none min-h-16 rounded-md border border-transparent text-foreground ${box}`}>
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
          spellCheck={false}
          aria-label="Frontmatter"
          className={`absolute inset-0 h-full min-h-0 resize-none overflow-hidden bg-transparent text-transparent caret-foreground dark:bg-transparent ${box}`}
        />
      </div>
    </div>
  );
}

const SAVE_DELAY_MS = 400;

/** Enough to pass PUT /api/workshop/obsidian-format without a 400 when folding a pending draft into a switch toggle. */
function isValidDraft(f: ObsidianFormatSettings): boolean {
  return Boolean(
    f.template.trim() &&
      f.template.length <= 4000 &&
      !/^---\s*$/m.test(f.template) &&
      Object.values(f.statuses).every((v) => v.trim()),
  );
}

/**
 * Settings → Content Workshop: Obsidian exports switch and optional custom frontmatter configuration.
 * Both switches start off; turning Custom frontmatter off preserves saved values until turned back on or reset.
 * Typing saves automatically after a short pause (and flushes on leave); Reset to default restores defaults.
 */
export function ObsidianSettings() {
  const [state, setState] = useState<ObsidianFormatResponse | null>(null);
  const [draft, setDraft] = useState<ObsidianFormatSettings | null>(null);
  const [resetting, setResetting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  const pendingRef = useRef<ObsidianFormatSettings | null>(null);

  const cancelPending = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const pending = pendingRef.current;
    pendingRef.current = null;
    return pending;
  };

  useEffect(() => {
    let active = true;
    void getObsidianFormat().then(
      (res) => {
        if (!active || !res || !res.format) return;
        setState(res);
        setDraft(res.format);
      },
      (e) => active && setError(msg(e)),
    );
    return () => {
      active = false;
    };
  }, []);

  useEffect(
    () => () => {
      const pending = cancelPending();
      if (pending) {
        void markSave(saveObsidianFormat({ customFrontmatter: true, format: pending })).catch(() => {});
      }
    },
    [],
  );

  const commit = (format: ObsidianFormatSettings, seq: number) => {
    void markSave(saveObsidianFormat({ customFrontmatter: true, format })).then(
      (res) => {
        if (seqRef.current !== seq) return;
        setState(res);
        setError(null);
      },
      (e) => {
        if (seqRef.current !== seq) return;
        setError(msg(e));
      },
    );
  };

  const toggle = (patch: { enabled?: boolean; customFrontmatter?: boolean }) => {
    if (!state) return;
    const prev = state;
    const pending = cancelPending();
    const seq = ++seqRef.current;
    setState({ ...state, ...patch });
    const body = pending && isValidDraft(pending) ? { ...patch, format: pending } : patch;
    void markSave(saveObsidianFormat(body)).then(
      (res) => {
        if (seqRef.current !== seq) return;
        setState(res);
        if (!pending) setDraft(res.format);
        setError(null);
      },
      (e) => {
        if (seqRef.current !== seq) return;
        setState(prev);
        saveFailed(msg(e));
      },
    );
  };

  const edit = (next: ObsidianFormatSettings, immediate = false) => {
    setDraft(next);
    setError(null);
    cancelPending();
    const seq = ++seqRef.current;
    if (immediate) {
      commit(next, seq);
      return;
    }
    pendingRef.current = next;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      pendingRef.current = null;
      commit(next, seq);
    }, SAVE_DELAY_MS);
  };

  const reset = () => {
    cancelPending();
    const seq = ++seqRef.current;
    setResetting(true);
    setError(null);
    void markSave(resetObsidianFormat())
      .then(
        (res) => {
          if (seqRef.current !== seq) return;
          setState(res);
          setDraft(res.format);
          setError(null);
        },
        (e) => {
          if (seqRef.current !== seq) return;
          setError(msg(e));
        },
      )
      .finally(() => setResetting(false));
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
              <div className="space-y-3 border-t border-border/50 px-3 py-3 sm:px-4">
                <TemplateField
                  value={draft.template}
                  onChange={(template) => edit({ ...draft, template })}
                  options={{
                    date: {
                      title: "Date format",
                      body: (
                        <>
                          <Input value={draft.dateFormat} onChange={(ev) => edit({ ...draft, dateFormat: ev.target.value })} spellCheck={false} aria-label="Date format" className="h-7 font-mono text-xs" />
                          <div className="grid grid-cols-2 gap-1">
                            {DATE_FORMATS.map((f) => (
                              <button
                                key={f}
                                type="button"
                                aria-pressed={draft.dateFormat === f}
                                onClick={() => edit({ ...draft, dateFormat: f }, true)}
                                className="rounded-md border border-border px-2 py-1 text-left text-xs text-foreground hover:bg-muted aria-pressed:border-violet-500 aria-pressed:bg-violet-500/10"
                              >
                                {formatDay(localDay(), f)}
                              </button>
                            ))}
                          </div>
                          <p className="text-[11px] text-muted-foreground">YYYY year, MM month, DD day, MMMM month name, dddd weekday, [text] as written.</p>
                        </>
                      ),
                    },
                    status: {
                      title: "Status values",
                      body: (
                        <div className="grid grid-cols-[7rem_1fr] items-center gap-x-2 gap-y-1">
                          {SESSION_STATUSES.map((s) => (
                            <ValueRow key={s.id} label={s.label} value={draft.statuses[s.id]} onChange={(v) => edit({ ...draft, statuses: { ...draft.statuses, [s.id]: v } })} />
                          ))}
                        </div>
                      ),
                    },
                    media: {
                      title: "Media values",
                      body: (
                        <div className="grid grid-cols-[7rem_1fr] items-center gap-x-2 gap-y-1">
                          {DOC_KINDS.map((k) => (
                            <ValueRow key={k.id} label={k.label} value={draft.media[k.id]} onChange={(v) => edit({ ...draft, media: { ...draft.media, [k.id]: v } })} />
                          ))}
                        </div>
                      ),
                    },
                  }}
                />
                <div className="space-y-1">
                  <span className="block text-xs font-medium text-foreground">Preview</span>
                  <pre className="overflow-x-auto rounded-md border border-border bg-muted/40 px-3 py-2 font-mono text-xs leading-5 text-foreground">{previewOf(draft)}</pre>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="button" variant="ghost" size="sm" disabled={resetting} onClick={reset}>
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
