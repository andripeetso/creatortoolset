import { useRef, useState } from "react";
import { Plus } from "lucide-react";
import { CONTEXT_CAPACITY_CHARS } from "@contracts/knowledge";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Card, EmptyRow, ErrorRow, Folded, FormDialog, ListRow, LoadingRow, RowMenu, Section, Status, moveItems, saveFailed } from "@/components/settings/ui";
import { useCachedList } from "@/lib/local-cache";
import { cn } from "@/lib/utils";
import { droppedFiles } from "../assistant/draft";
import { onlyPageMarks, pdfPages, pdfText } from "@/lib/pdf-text";
import { useWorkspace } from "@/lib/workspace";
import {
  SOURCE_KINDS,
  addScan,
  addSource,
  addSourceLink,
  deleteSource,
  listSources,
  patchProject,
  patchSource,
  readSourceAgain,
  sourceTextUrl,
  type KnowledgeSource,
} from "@/lib/workshop";

const ACCEPT = ".md,.markdown,.txt,.text,.pdf,.docx,.odt,.epub,text/plain,text/markdown,application/pdf,video/*,audio/*";
const SCAN_PAGES = 600; // the server's SOURCE_LIMITS.scanPages

type SourceBody = { text: string } | { file: string } | { pages: string[] };

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const base64 = async (file: File) => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};
const stamp = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/** A video or recording, transcribed here in the browser (Whisper, the same as Caption Studio's local engine). */
async function videoText(file: File, say: (s: string) => void): Promise<string> {
  const [{ extractAudio }, { detectDevice, transcribeAudio }] = await Promise.all([import("@/lib/audio"), import("@/lib/transcribe")]);
  say(`Taking the sound out of ${file.name}…`);
  const { pcm } = await extractAudio(file);
  const words = await transcribeAudio(pcm, "Xenova/whisper-base", null, await detectDevice(), {
    onLoadProgress: (p) => say(`Loading the transcriber: ${Math.round(p * 100)}%`),
    onTranscribeStart: () => say(`Transcribing ${file.name}…`),
  }).promise;
  // a time mark every ~30 s, so a part can be found again
  let out = "";
  let mark = -30;
  for (const w of words) {
    if (w.start - mark >= 30) {
      out += `${out ? "\n" : ""}[${stamp(w.start)}] `;
      mark = w.start;
    }
    out += `${w.text.trim()} `;
  }
  if (!out.trim()) throw new Error(`No speech in ${file.name}`);
  return out.trim();
}

/** Any dropped file → what the server takes: text read here, a document for the server, or a scan's pages. */
async function toSource(file: File, say: (s: string) => void): Promise<SourceBody> {
  const n = file.name.toLowerCase();
  if (n.endsWith(".pdf") || file.type === "application/pdf") {
    const text = await pdfText(file, (i, total) => say(`Reading ${file.name}: page ${i} of ${total}`));
    if (!onlyPageMarks(text)) return { text };
    return { pages: await pdfPages(file, SCAN_PAGES, (i, total) => say(`Reading ${file.name}: page ${i} of ${total}`)) };
  }
  if (/\.(docx|odt|epub)$/.test(n)) return { file: await base64(file) };
  if (file.type.startsWith("video/") || file.type.startsWith("audio/") || /\.(mp4|mov|m4v|webm|mkv|m4a|mp3|wav|aac)$/.test(n)) return { text: await videoText(file, say) };
  if (TEXT_FILE.test(n) || file.type.startsWith("text/")) return { text: await file.text() };
  throw new Error(`${file.name}: not a PDF, Word, EPUB, video, Markdown or text file`);
}

const TEXT_FILE = /\.(md|markdown|txt|text|csv|tsv|json|yaml|yml|html?|srt|vtt)$/;
/** A file a folder brings that can be read; anything else in the folder (pictures, .DS_Store) is passed over. */
const readable = (f: File) => /\.(pdf|docx|odt|epub|mp4|mov|m4v|webm|mkv|m4a|mp3|wav|aac)$/i.test(f.name) || TEXT_FILE.test(f.name.toLowerCase()) || /^(text|video|audio)\//.test(f.type) || f.type === "application/pdf";
/** Its path in a dropped or picked folder ("kit/voice.md"), else its name. */
const pathOf = (f: File) => f.webkitRelativePath || f.name;
const folderOf = (s: KnowledgeSource) => (s.name.includes("/") ? s.name.split("/")[0]! : "");
const timeOf = (t: number) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const count = (n: number) => `${n} file${n === 1 ? "" : "s"}`;
/** "4 files · 2 read · 1 failed": the read count only while some, not all, are read. */
const tally = (list: KnowledgeSource[]) => {
  const read = list.filter((s) => s.status === "read").length;
  const failed = list.filter((s) => s.status === "failed").length;
  return [count(list.length), read > 0 && read < list.length && `${read} read`, failed > 0 && `${failed} failed`].filter(Boolean).join(" · ");
};

type Workspace = ReturnType<typeof useWorkspace.getState>["projects"][number];

/**
 * Context files, drawn from the Settings kit in both places: the Content Workshop's Knowledge tab (the account's files as
 * the open workspace reads them: its own and the ones for every workspace, each moved or switched off from its row's
 * menu) and, with `projectId`, a workspace's own in Settings → Details (no workspace choice). Add is one button with a
 * menu (files, a folder, text, a link) and the whole section takes a drop; a folder opens into its files, one context
 * file each, under a folded card with its name. Each file is read once by the server and filed (what kind it is, what
 * it is about): its row says that, or where the reading is. `readOnly`: the list and Open, nothing else.
 */
export function KnowledgePanel({ projectId, readOnly }: { projectId?: string; readOnly?: boolean } = {}) {
  const projects = useWorkspace((s) => s.projects);
  const current = useWorkspace((s) => s.currentProjectId);
  const here = projectId ?? current;
  // a saved list, live: a read running on the Mac saves as it goes, and each save refetches it (lib/local-cache)
  const { items: listed, setItems: setSources, error: loadError } = useCachedList<KnowledgeSource>(
    projectId ? `workshop/sources?ws=${projectId}` : "workshop/sources",
    () => listSources(projectId),
  );
  const sources = projectId ? listed.filter((s) => s.projectId === projectId) : listed;
  const [adding, setAdding] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const [dialog, setDialog] = useState<"text" | "link" | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const folderRef = useRef<HTMLInputElement>(null);

  const put = (s: KnowledgeSource) => setSources((list) => (list.some((x) => x.id === s.id) ? list.map((x) => (x.id === s.id ? s : x)) : [...list, s]));
  // kept to another workspace: it leaves this one's list, as the server's would
  const moved = (s: KnowledgeSource) => (s.projectId && here && s.projectId !== here && projects.some((p) => p.id === s.projectId) ? setSources((l) => l.filter((x) => x.id !== s.id)) : put(s));

  const add = async (files: FileList | File[] | null) => {
    if (!files?.length) return;
    setError(null);
    // a folder's files: the ones that can be read, each its own context file named by its path in the folder
    const all = Array.from(files);
    const list = all.filter((f) => !f.webkitRelativePath || readable(f));
    const skipped = all.length - list.length;
    const failed: string[] = [];
    for (const [i, file] of list.entries()) {
      const name = pathOf(file);
      const of = list.length > 1 ? ` (${i + 1} of ${list.length})` : "";
      try {
        setAdding(`Reading ${name}${of}…`);
        const body = await toSource(file, setAdding);
        setAdding(`Adding ${name}${of}…`);
        put("pages" in body ? await addScan(name, body.pages, (n) => setAdding(`Sending ${name}: page ${n} of ${body.pages.length}`), projectId) : await addSource({ name, ...body, projectId }));
      } catch (e) {
        failed.push(message(e));
      }
    }
    setAdding(null);
    const notes = [...(failed.length > 2 ? [`${count(failed.length)} not added: ${failed[0]}`] : failed), ...(skipped ? [`${count(skipped)} in the folder left out (pictures, other formats)`] : [])];
    if (notes.length) setError(notes.join(" · "));
  };

  const toggleProject = (sourceId: string) => {
    const p = projects.find((x) => x.id === here);
    if (!p) return;
    const off = p.off ?? [];
    return patchProject(p.id, { off: off.includes(sourceId) ? off.filter((x) => x !== sourceId) : [...off, sourceId] });
  };

  const row = (s: KnowledgeSource, folder = "") => (
    <FileRow
      key={s.id}
      s={s}
      folder={folder}
      here={projects.find((p) => p.id === here)}
      workspaces={projects}
      own={!!projectId}
      readOnly={readOnly}
      onMove={(to) => patchSource(s.id, { projectId: to }).then(moved)}
      onRead={() => readSourceAgain(s.id).then(put)}
      onDelete={() => deleteSource(s.id).then(() => setSources((l) => l.filter((x) => x.id !== s.id)))}
      onToggle={() => toggleProject(s.id)}
    />
  );
  const grouped = groups(sources);
  const loose = grouped.find(([folder]) => !folder)?.[1] ?? [];
  const failed = error || (!sources.length && loadError);
  const held = listed.filter((x) => !x.projectId || x.projectId === here).reduce((n, x) => n + x.chars, 0);

  return (
    <div
      // the whole section takes a drop; a dropped folder opens into its files (and its folders')
      {...(!readOnly && {
        onDragOver: (e: React.DragEvent) => {
          e.preventDefault();
          setOver(true);
        },
        onDragLeave: (e: React.DragEvent) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setOver(false),
        onDrop: (e: React.DragEvent) => {
          e.preventDefault();
          setOver(false);
          void droppedFiles(e.dataTransfer).then((d) => add(d.files), (err) => setError(message(err)));
        },
      })}
      className={cn("rounded-xl outline-2 outline-offset-8 outline-transparent transition-colors", over && "outline-dashed outline-ring")}
    >
      <Section
        id={projectId ? "workspace-files" : undefined}
        title="Context files"
        action={
          !readOnly && (
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <Button size="xs" variant="ghost" disabled={!!adding}>
                  <Plus className="size-3" /> Add
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-40">
                {(
                  [
                    ["Files", () => inputRef.current?.click()],
                    ["Folder", () => folderRef.current?.click()],
                    ["Text", () => setDialog("text")],
                    ["Link", () => setDialog("link")],
                  ] as const
                ).map(([label, run]) => (
                  <DropdownMenuItem key={label} className="text-sm" onSelect={run}>
                    {label}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )
        }
      >
        <input ref={inputRef} type="file" multiple accept={ACCEPT} hidden onChange={(e) => void add(e.target.files).then(() => (e.target.value = ""))} />
        <input ref={folderRef} type="file" multiple {...{ webkitdirectory: "" }} hidden onChange={(e) => void add(e.target.files).then(() => (e.target.value = ""))} />
        {(adding || failed) && (
          <Card>
            {adding && <LoadingRow title={adding} />}
            {failed && <ErrorRow title={failed} />}
          </Card>
        )}
        {grouped.map(([folder, rows]) => {
          if (!folder) return null;
          return (
            <Folded key={folder} title={folder} summary={tally(rows)}>
              {rows.map((s) => row(s, folder))}
            </Folded>
          );
        })}
        {(loose.length > 0 || !sources.length) && <Card>{sources.length ? loose.map((s) => row(s)) : <EmptyRow title="No context files" />}</Card>}
        {sources.length > 0 && <Capacity sources={sources} held={held} />}
      </Section>
      {dialog && <AddDialog kind={dialog} projectId={projectId} onAdded={put} onClose={() => setDialog(null)} />}
    </div>
  );
}

/** One context file: its name, what it was filed as, where its reading is, and its menu. */
function FileRow({
  s,
  folder,
  here,
  workspaces,
  own,
  readOnly,
  onMove,
  onRead,
  onDelete,
  onToggle,
}: {
  s: KnowledgeSource;
  /** shown under its folder: the folder's name is left off its own */
  folder: string;
  /** the workspace the list is of */
  here: Workspace | undefined;
  workspaces: Workspace[];
  /** in a workspace's own settings: no choice of workspaces */
  own: boolean;
  /** the list and Open only */
  readOnly?: boolean;
  onMove: (to: string | null) => Promise<unknown>;
  onRead: () => Promise<unknown>;
  onDelete: () => Promise<unknown>;
  onToggle: () => unknown;
}) {
  const filed = [s.status === "read" && s.kind && SOURCE_KINDS.find((k) => k.id === s.kind)?.label, s.about].filter(Boolean).join(" · ");
  // a file for every workspace, switched off in this one
  const shared = !own && !s.projectId && !!here;
  const off = shared && (here.off ?? []).includes(s.id);
  const state =
    s.status === "reading" ? (
      <Status>Reading</Status>
    ) : s.status === "queued" ? (
      <Status>{s.waitUntil ? `Usage limit reached, resumes at ${timeOf(s.waitUntil)}` : "Queued"}</Status>
    ) : s.status === "new" ? (
      <Status tone="attention">Not read</Status>
    ) : s.status === "failed" ? (
      <Status tone="broken">
        <span title={s.error}>{s.error || "Not read"}</span>
      </Status>
    ) : null;
  const open = () => void window.open(sourceTextUrl(s.id), "_blank", "noopener");
  return (
    <ListRow
      title={folder ? s.name.slice(folder.length + 1) : s.name}
      subtitle={filed && <span title={s.about}>{filed}</span>}
      status={
        (state || off) && (
          <span className="flex min-w-0 flex-wrap gap-x-3">
            {state}
            {off && <Status>Off in this workspace</Status>}
          </span>
        )
      }
      actions={
        readOnly ? (
          <Button size="sm" variant="ghost" onClick={open}>
            Open
          </Button>
        ) : (
          <>
            {s.status === "failed" && (
              <Button size="sm" variant="outline" onClick={() => void onRead().catch((e) => saveFailed(message(e)))}>
                Retry
              </Button>
            )}
            <RowMenu
              label="Context file actions"
              items={[
                { label: "Open", onSelect: open },
                ...(s.status === "reading" || s.status === "failed" ? [] : [{ label: s.status === "new" ? "Read" : "Read again", onSelect: onRead }]),
                ...(shared ? [{ label: off ? "Turn on in this workspace" : "Turn off in this workspace", onSelect: onToggle }] : []),
                ...(own ? [] : moveItems(workspaces, s.projectId, onMove)),
                { label: "Delete", destructive: true, confirm: { title: "Delete this context file?" }, onSelect: onDelete },
              ]}
            />
          </>
        )
      }
    />
  );
}

/** Add text (pasted or typed, with a name) or a link (an article, a video): the server reads it like a file. */
function AddDialog({ kind, projectId, onAdded, onClose }: { kind: "text" | "link"; projectId?: string; onAdded: (s: KnowledgeSource) => void; onClose: () => void }) {
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    const v = value.trim();
    if (!v) return setMissing(true);
    setBusy(true);
    setError(null);
    try {
      onAdded(kind === "link" ? await addSourceLink(v, projectId) : await addSource({ name: name.trim() || v.split("\n", 1)[0]!.slice(0, 80), text: value, projectId }));
      onClose();
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  };
  const needs = missing && !value.trim();
  const field = { value, "aria-invalid": needs || undefined, onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setValue(e.target.value) };
  return (
    <FormDialog open onOpenChange={(o) => !o && onClose()} title={kind === "link" ? "Add link" : "Add text"} submitLabel="Add" onSubmit={submit} busy={busy} error={error}>
      {kind === "link" ? (
        <Input {...field} aria-label="Link" placeholder="https://" autoComplete="off" />
      ) : (
        <>
          <Input value={name} onChange={(e) => setName(e.target.value)} aria-label="Name" placeholder="Name" autoComplete="off" />
          <Textarea {...field} aria-label="Text" placeholder="Text" rows={8} className="max-h-[50vh] text-sm" />
        </>
      )}
      {needs && (
        <p role="alert" className="text-xs text-red-600 dark:text-red-400">
          {kind === "link" ? "Needs a link" : "Needs text"}
        </p>
      )}
    </FormDialog>
  );
}

/** Folders first (in the order they came), each with its files; loose files after, under "". */
function groups(sources: KnowledgeSource[]): Array<[string, KnowledgeSource[]]> {
  const by = new Map<string, KnowledgeSource[]>();
  for (const s of sources) by.set(folderOf(s), [...(by.get(folderOf(s)) ?? []), s]);
  const loose = by.get("");
  by.delete("");
  return [...by, ...(loose ? [["", loose] as [string, KnowledgeSource[]]] : [])];
}

/** One quiet line: how many files, how many of them are read (while not all are), and how much of the workspace's room they take (amber from 90%). */
function Capacity({ sources, held }: { sources: KnowledgeSource[]; held: number }) {
  const pct = Math.min(100, (held / CONTEXT_CAPACITY_CHARS) * 100);
  return (
    <p className="px-0.5">
      <Status tone={pct >= 90 ? "attention" : undefined}>
        {tally(sources)} · {pct < 1 ? "under 1" : Math.round(pct)}% of the workspace's context used
      </Status>
    </p>
  );
}
