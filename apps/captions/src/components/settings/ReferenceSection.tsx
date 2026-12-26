import { useEffect, useState } from "react";
import { referenceKinds, type ContextPage, type ContextItem, type CreativeReference } from "@contracts/creative-context";
import { downloadText } from "@/lib/download";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useMe } from "@/lib/auth";
import { Card, EmptyRow, ErrorRow, FormDialog, ListRow, LoadingRow, RowMenu, Section, SettingsSelect, WorkspacePick, inWorkspace, useSettingsWorkspace } from "./ui";

const labels = { observation: "Observation", reference: "Reference", truth: "Fact", decision: "Decision", production: "Production", example: "Example", preference: "Preference", hypothesis: "Hypothesis", result: "Result", skill: "Skill", rule: "Rule", knowledge: "Document", workspace: "Workspace" };
const types = referenceKinds.map(value => ({ value, label: labels[value] }));
const message = (e: unknown) => e instanceof Error ? e.message : "Could not load references.";
async function request<T>(workspace: string | null, path: string, method = "GET", body?: unknown, signal?: AbortSignal): Promise<T> {
  const r = await fetch("/api/context" + path, inWorkspace(workspace, { method, signal,
    ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) }));
  const value = await r.json();
  if (!r.ok) throw new Error(value.error || "Could not load references.");
  return value;
}

async function exportRecords(workspace: string | null, ids: string[], revision?: number) {
  const path = "/export" + (revision == null ? "" : "?revision=" + revision);
  const rows = await request<ContextItem[]>(workspace, path, "POST", ids);
  downloadText("references.json", JSON.stringify(rows, null, 2), "application/json");
}

export function ReferenceSection() {
  const w = useSettingsWorkspace("one");
  return <References key={w.id} workspace={w.id} name={w.many ? w.name(w.id) : ""} />;
}

function References({ workspace, name }: { workspace: string | null; name: string }) {
  const me = useMe();
  const writable = !!me && !me.viewOnly;
  const [q, setQ] = useState("");
  const [kind, setKind] = useState("all");
  const [offset, setOffset] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [page, setPage] = useState<ContextPage>();
  const [error, setError] = useState("");
  const [importing, setImporting] = useState(false);
  const [importStatus, setImportStatus] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [exporting, setExporting] = useState(false);
  const [open, setOpen] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const params = new URLSearchParams({ q, offset: String(offset), limit: "10", ...(kind !== "all" && { kind }) });
      void request<ContextPage>(workspace, "?" + params, "GET", undefined, controller.signal)
        .then(p => { if (!controller.signal.aborted) { setPage(p); setError(""); } })
        .catch(e => { if (!controller.signal.aborted) setError(message(e)); });
    }, 180);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [q, kind, offset, workspace, refresh]);
  const reload = () => { setSelected([]); setOpen(undefined); setOffset(0); setRefresh(n => n + 1); };
  const exportSelected = async () => {
    setExporting(true);
    try { await exportRecords(workspace, selected); } catch (e) { setImportStatus(message(e)); } finally { setExporting(false); }
  };
  const fromChats = async () => {
    setImporting(true);
    setImportStatus("Reading older chats…");
    try {
      const { added, missing } = await request<{ added: number; missing: number }>(workspace, "/from-chats", "POST");
      setImportStatus(`Added ${added} ${added === 1 ? "reference" : "references"}.` + (missing ? ` Missing attachments: ${missing}.` : ""));
      setKind("all");
      setQ("");
      reload();
    } catch (e) { setImportStatus(message(e)); } finally { setImporting(false); }
  };
  const importFile = async (file: File) => {
    setImporting(true);
    setImportStatus("Reading references…");
    try {
      const rows: unknown = JSON.parse(await file.text());
      if (!Array.isArray(rows) || !rows.length) throw new Error("Choose a JSON array of references.");
      const { saved } = await request<{ saved: ContextItem[] }>(workspace, "", "POST", rows);
      const existing = saved.filter(x => x.receipt === "existing").length;
      const deleted = saved.filter(x => x.receipt === "deleted").length;
      const added = saved.length - existing - deleted;
      setImportStatus(`Added ${added} ${added === 1 ? "reference" : "references"}.` +
        (existing ? ` ${existing} already saved.` : "") + (deleted ? ` Skipped ${deleted} previously deleted.` : ""));
      setKind("all");
      setQ("");
      reload();
    } catch (e) { setImportStatus(e instanceof SyntaxError ? "Check the JSON file." : message(e)); } finally { setImporting(false); }
  };
  return <Section id="creative-references" title="Creative references" action={writable &&
    <div className="flex flex-wrap gap-2">
      <Button size="sm" variant="outline" disabled={importing} onClick={() => void fromChats()}>Import older chats</Button>
      <Button asChild size="sm" variant="outline"><label>Import JSON<input className="sr-only" type="file" disabled={importing} accept=".json,application/json"
        onChange={e => { const file = e.target.files?.[0]; e.target.value = ""; if (file) void importFile(file); }} /></label></Button>
      <Button size="sm" variant="outline" onClick={() => setOpen("new")}>Add reference</Button>
    </div>}>
    <WorkspacePick mode="one" />
    {importStatus && <p className="mb-2 text-sm" role="status">{importStatus}</p>}
    <p className="mb-3 text-sm text-muted-foreground">Find references, decisions, skills and documents{name && " in " + name}. Chat observations follow the original chat. Saved links, pictures and pasted text stay here after chat deletion. Links alone do not save the media.</p>
    <div className="mb-3 flex flex-wrap gap-2">
      <Input className="min-w-36 flex-1" aria-label="Search references" placeholder="Search references" value={q} onChange={e => { setQ(e.target.value); setOffset(0); }} />
      <SettingsSelect label="Type" value={kind} options={[{ value: "all", label: "All types" }, ...Object.entries(labels).map(([value, label]) => ({ value, label }))]}
        onValueChange={value => { setKind(value); setOffset(0); }} />
    </div>
    {!!selected.length && <div className="mb-2 flex items-center gap-2">
      <Button size="sm" variant="outline" disabled={exporting} onClick={exportSelected}>Export selected ({selected.length})</Button>
      <Button size="sm" variant="ghost" disabled={exporting} onClick={() => setSelected([])}>Clear selection</Button>
      <span className="text-sm text-muted-foreground">Includes source details and links. Media stays in your library.</span>
    </div>}
    <Card>
      {error ? <ErrorRow title="Could not load references" detail={error} retry={reload} /> : !page ? <LoadingRow /> :
        !page.hits.length ? <EmptyRow title="No matches" /> : page.hits.map(h =>
          <ListRow key={h.id} title={h.title} subtitle={<span className="line-clamp-2">{h.snippet}</span>} status={labels[h.kind]}
            actions={<>
              {!h.id.includes(":") && <input type="checkbox" aria-label={"Select " + h.title} checked={selected.includes(h.id)}
                disabled={exporting} onChange={e => setSelected(e.target.checked ? [...selected, h.id] : selected.filter(id => id !== h.id))} />}
              <Button variant="outline" size="sm" onClick={() => setOpen(h.id)}>Open</Button>
              {writable && !h.id.includes(":") && <RowMenu label="Reference actions" items={[{ label: "Delete", destructive: true,
                confirm: { title: "Delete this reference and its revisions?" },
                onSelect: async () => { await request(workspace, "/" + h.id + "?revision=" + h.revision, "DELETE"); reload(); } }]} />}
            </>} />)}
    </Card>
    {page && (offset > 0 || page.next_offset != null) && <div className="mt-2 flex items-center justify-end gap-2">
      <Button size="sm" variant="outline" disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 10))}>Previous</Button>
      <Button size="sm" variant="outline" disabled={page.next_offset == null} onClick={() => setOffset(page.next_offset!)}>Next</Button>
    </div>}
    {open && <ReferenceDialog key={open} id={open} workspace={workspace} writable={writable} close={() => setOpen(undefined)} saved={reload} />}
  </Section>;
}

function ReferenceDialog({ id, workspace, writable, close, saved }: {
  id: string; workspace: string | null; writable: boolean; close: () => void; saved: () => void;
}) {
  const fresh = id === "new";
  const [revision, setRevision] = useState<number>();
  const [item, setItem] = useState<Partial<ContextItem> & { revisions?: number[] }>(fresh ? { kind: "reference" } : {});
  const [busy, setBusy] = useState(!fresh);
  const [error, setError] = useState("");
  useEffect(() => {
    if (fresh) return;
    const controller = new AbortController();
    void request<ContextItem>(workspace, "/" + encodeURIComponent(id) + (revision ? "?revision=" + revision : ""), "GET", undefined, controller.signal)
      .then(value => { if (!controller.signal.aborted) { setItem(value); setError(""); } })
      .catch(e => { if (!controller.signal.aborted) setError(message(e)); })
      .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [id, workspace, fresh, revision]);
  const editable = writable && !id.includes(":") && (fresh || item.revision === item.revisions?.[0]);
  const save = async () => {
    if (!editable) return close();
    setBusy(true);
    try {
      await request(workspace, fresh ? "" : "/" + id, fresh ? "POST" : "PUT", {
        ...item, tags: item.tags?.map(s => s.trim()).filter(Boolean), related: item.related?.map(s => s.trim()).filter(Boolean),
      });
      saved();
    } catch (e) { setError(message(e)); setBusy(false); }
  };
  const exportRecord = async () => {
    setBusy(true);
    try {
      if (item.kind === "skill") {
        const skill = await request<{ text: string }>(workspace, "/" + encodeURIComponent(id) + "?format=markdown&revision=" + item.revision);
        downloadText("SKILL.md", skill.text);
      } else if (id.includes(":")) {
        downloadText("context.md", [item.title, item.source, item.quote, item.text].filter(Boolean).join("\n\n"));
      } else await exportRecords(workspace, [id], item.revision);
    } catch (e) { setError(message(e)); } finally { setBusy(false); }
  };
  const field = (key: keyof Pick<CreativeReference, "production_id" | "edit_id" | "review_id" | "workshop_id" | "version_id" | "actor" | "title" | "source" | "text" | "reason" | "outcome" | "production" | "quote">, label: string, rows = 0) => {
    if (!editable && !item[key]) return null;
    const props = { value: item[key] ?? "", readOnly: !editable, required: key === "title",
      onChange: (e: { target: { value: string } }) => setItem({ ...item, [key]: e.target.value }) };
    return <label className="block space-y-1 text-sm">{label}{rows ? <Textarea rows={rows} {...props} /> : <Input {...props} />}</label>;
  };
  return <FormDialog open wide title={fresh ? "Add reference" : item.kind ? labels[item.kind] : "Reference"} busy={busy}
    submitLabel={editable ? "Save" : "Done"} onSubmit={save} error={error} onOpenChange={o => { if (!o) close(); }}>
    {item.revisions && item.revisions.length > 1 && <SettingsSelect label="Revision" value={String(item.revision)}
      options={item.revisions.map(n => ({ value: String(n), label: "Revision " + n }))} disabled={busy}
      onValueChange={v => { setBusy(true); setRevision(Number(v)); }} />}
    {editable && <SettingsSelect label="Type" value={item.kind ?? "reference"} options={types}
      onValueChange={v => setItem({ ...item, kind: v as CreativeReference["kind"] })} />}
    {field("title", "Title")}
    {field("source", "Link or location")}
    {item.source && /^https?:\/\//i.test(item.source) && <a href={item.source} target="_blank" rel="noreferrer" className="text-sm underline">Open original</a>}
    {item.capture && item.kind !== "observation" && <p className="text-sm text-muted-foreground">Saved from a chat. The first revision holds the original.</p>}
    {item.imageSource && item.imageSource === item.source && <img alt={item.title} className="max-h-64" src={"/api/context/" + encodeURIComponent(id) + "/image" + (workspace ? "?workspace=" + encodeURIComponent(workspace) : "")} />}
    {item.attachment && <p className="text-sm text-muted-foreground" role="status">
      {{ saved: "Saved", pointer: "Location only", incomplete: "Original unavailable", pending: "Saving", failed: "Could not save" }[item.attachment.state]}
      {item.attachment.reason && " · " + item.attachment.reason}</p>}
    {item.observed_at != null && <p className="text-sm text-muted-foreground">Observed {new Date(item.observed_at).toLocaleString()}</p>}
    {field("text", "Material", 5)}
    {field("quote", "Original words", 3)}
    {field("reason", "Why it matters", 2)}
    {field("outcome", "What happened", 2)}
    {field("production", "Production")}
    {!fresh && item.revision != null && !id.includes(":") &&
      <RelatedEvidence key={item.revision} workspace={workspace} id={id} revision={item.revision} />}
    <details className="text-sm">
      <summary className="cursor-pointer">Source and project details</summary>
      <div className="mt-2 space-y-2">
        {field("actor", "Recorded by")}
        {field("production_id", "Production ID")}
        {field("workshop_id", "Workshop project ID")}
        {field("edit_id", "Edit ID")}
        {field("review_id", "Review ID")}
        {field("version_id", "Media version ID")}
        {item.relations?.map((r, i) => <p key={i} className="break-all">{r.type.replaceAll("_", " ")} · {r.id}{r.revision && " · revision " + r.revision}</p>)}
        {(item.attachment?.sha256 || item.sha256) && <p className="break-all">SHA-256 · {item.attachment?.sha256 ?? item.sha256}</p>}
      </div>
    </details>
    {!fresh && item.id && <Button type="button" size="sm" variant="outline"
      disabled={busy} onClick={exportRecord}>{item.kind === "skill" ? "Export SKILL.md" : id.includes(":") ? "Export Markdown" : "Export saved revision"}</Button>}
    {(["tags", "related"] as const).map(key => (editable || item[key]?.length) ? <label key={key} className="block space-y-1 text-sm">
      {key === "tags" ? "Tags, one per line" : "Related item IDs, one per line"}
      <Textarea rows={2} readOnly={!editable} value={item[key]?.join("\n") ?? ""}
        onChange={e => setItem({ ...item, [key]: e.target.value.split("\n") })} /></label> : null)}
    {!fresh && <p className="select-all break-all text-xs text-muted-foreground">{id}</p>}
    {(editable || item.start_s != null || item.end_s != null) && <div className="flex gap-3">{(["start_s", "end_s"] as const).map(k =>
      <label key={k} className="text-sm">{k === "start_s" ? "Start (seconds)" : "End (seconds)"}
        <Input type="number" min={0} step="any" value={item[k] ?? ""} readOnly={!editable} onChange={e =>
          setItem({ ...item, [k]: e.target.value === "" ? undefined : e.target.valueAsNumber })} /></label>)}</div>}
  </FormDialog>;
}

type EvidencePage = {
  items: (Pick<ContextItem, "id" | "revision" | "title" | "source" | "start_s"> & { direct: boolean })[];
  next_offset?: number;
};

/** Inspect the saved evidence alongside an unsaved interpretation without replacing the form. */
function RelatedEvidence({ workspace, id, revision }: { workspace: string | null; id: string; revision: number }) {
  const [offset, setOffset] = useState<number>();
  const [page, setPage] = useState<EvidencePage>();
  const [unavailable, setUnavailable] = useState<string[]>([]);
  const [target, setTarget] = useState<EvidencePage["items"][number]>();
  const [record, setRecord] = useState<ContextItem>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (offset == null) return;
    const controller = new AbortController();
    const get = <T,>(path: string) => request<T>(workspace, path, "GET", undefined, controller.signal);
    const load = async () => {
      setError("");
      if (target) {
        const item = await get<ContextItem>("/" + encodeURIComponent(target.id) + "?revision=" + target.revision);
        if (!controller.signal.aborted) setRecord(item);
      } else {
        const data = await get<{ history: { related: EvidencePage; unavailable: string[] } }>(
          "/" + encodeURIComponent(id) + "?length=1&revision=" + revision + "&history=related&history_limit=5&history_offset=" + offset);
        if (!controller.signal.aborted) {
          setPage(data.history.related);
          setUnavailable(data.history.unavailable);
        }
      }
    };
    void load().catch(e => { if (!controller.signal.aborted) setError(message(e)); });
    return () => controller.abort();
  }, [workspace, id, revision, offset, target]);
  const showPage = (n?: number) => { setOffset(n); setPage(undefined); setRecord(undefined); setTarget(undefined); setError(""); };
  return <div className="space-y-2 text-sm">
    <Button type="button" size="sm" variant="outline" onClick={() => showPage(offset == null ? 0 : undefined)}>
      {offset == null ? "Show related records" : "Hide related records"}
    </Button>
    {error && <p role="alert">{error}</p>}
    {offset != null && !error && (target ? !record : !page) && <p role="status">Loading…</p>}
    {target && <div className="space-y-2">
      <Button type="button" size="sm" variant="ghost" onClick={() => showPage(offset)}>Back to related records</Button>
      {record && <div className="max-h-60 space-y-2 overflow-auto whitespace-pre-wrap break-words">
        <strong>{record.title} · revision {record.revision}</strong>
        {record.source && <p className="break-all">{record.source}</p>}
        {record.quote && <blockquote>{record.quote}</blockquote>}
        {record.text && <p>{record.text}</p>}
        {record.reason && <p>{record.reason}</p>}
        {record.outcome && <p>{record.outcome}</p>}
      </div>}
    </div>}
    {offset != null && page && !target && <>
      {!page.items.length && !unavailable.length && <p>No related records found.</p>}
      {unavailable.map(id => <p key={id} className="break-all">Linked record or revision unavailable · {id}</p>)}
      {page.items.map(row => <button key={row.id + ":" + row.revision} type="button"
        className="block text-left underline" onClick={() => setTarget(row)}>
        {row.title}{row.start_s != null && " · " + row.start_s + " s"} · {row.direct ? "Linked" : "Shared details"}
      </button>)}
      {offset > 0 && <Button type="button" size="sm" variant="ghost" onClick={() => showPage(offset - 5)}>Previous</Button>}
      {page.next_offset != null && <Button type="button" size="sm" variant="ghost" onClick={() => showPage(page.next_offset)}>Next</Button>}
    </>}
  </div>;
}
