import { useEffect, useState } from "react";
import { referenceKinds, type ContextPage, type ContextItem, type CreativeReference } from "@contracts/creative-context";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useMe } from "@/lib/auth";
import { Card, EmptyRow, ErrorRow, FormDialog, ListRow, LoadingRow, RowMenu, Section, SettingsSelect, WorkspacePick, inWorkspace, useSettingsWorkspace } from "./ui";

const labels = { reference: "Reference", truth: "Fact", decision: "Decision", production: "Production", example: "Example", preference: "Preference", hypothesis: "Hypothesis", result: "Result", skill: "Skill", rule: "Rule", knowledge: "Document", workspace: "Workspace" };
const types = referenceKinds.map(value => ({ value, label: labels[value] }));
const message = (e: unknown) => e instanceof Error ? e.message : "Could not load references.";
async function request<T>(workspace: string | null, path: string, method = "GET", body?: unknown, signal?: AbortSignal): Promise<T> {
  const r = await fetch("/api/context" + path, inWorkspace(workspace, { method, signal,
    ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) }));
  const value = await r.json();
  if (!r.ok) throw new Error(value.error || "Could not load references.");
  return value;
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
  const [importStatus, setImportStatus] = useState("");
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
  const reload = () => { setOpen(undefined); setOffset(0); setRefresh(n => n + 1); };
  const fromChats = async () => {
    setImportStatus("Reading older chats…");
    try {
      const { added, missing } = await request<{ added: number; missing: number }>(workspace, "/from-chats", "POST");
      setImportStatus(`Added ${added} ${added === 1 ? "reference" : "references"}.` + (missing ? ` Missing attachments: ${missing}.` : ""));
      setKind("all");
      setQ("");
      reload();
    } catch (e) { setImportStatus(message(e)); }
  };
  const importFile = async (file: File) => {
    setImportStatus("Reading references…");
    try {
      const rows: unknown = JSON.parse(await file.text());
      if (!Array.isArray(rows) || !rows.length) throw new Error("Choose a JSON array of references.");
      await request(workspace, "", "POST", rows);
      setImportStatus(`Added ${rows.length} ${rows.length === 1 ? "reference" : "references"}.`);
      setKind("all");
      setQ("");
      reload();
    } catch (e) { setImportStatus(e instanceof SyntaxError ? "Check the JSON file." : message(e)); }
  };
  return <Section id="creative-references" title="Creative references" action={writable &&
    <div className="flex flex-wrap gap-2">
      <Button size="sm" variant="outline" onClick={() => void fromChats()}>Import older chats</Button>
      <Button asChild size="sm" variant="outline"><label>Import JSON<input className="sr-only" type="file" accept=".json,application/json"
        onChange={e => { const file = e.target.files?.[0]; e.target.value = ""; if (file) void importFile(file); }} /></label></Button>
      <Button size="sm" variant="outline" onClick={() => setOpen("new")}>Add reference</Button>
    </div>}>
    <WorkspacePick mode="one" />
    {importStatus && <p className="mb-2 text-sm" role="status">{importStatus}</p>}
    <p className="mb-3 text-sm text-muted-foreground">Find references, decisions, skills and documents{name && " in " + name}. New chat links, pictures and pasted text stay here even after you delete the chat.</p>
    <div className="mb-3 flex flex-wrap gap-2">
      <Input className="min-w-36 flex-1" aria-label="Search references" placeholder="Search references" value={q} onChange={e => { setQ(e.target.value); setOffset(0); }} />
      <SettingsSelect label="Type" value={kind} options={[{ value: "all", label: "All types" }, ...Object.entries(labels).map(([value, label]) => ({ value, label }))]}
        onValueChange={value => { setKind(value); setOffset(0); }} />
    </div>
    <Card>
      {error ? <ErrorRow title="Could not load references" detail={error} retry={reload} /> : !page ? <LoadingRow /> :
        !page.hits.length ? <EmptyRow title="No matches" /> : page.hits.map(h =>
          <ListRow key={h.id} title={h.title} subtitle={<span className="line-clamp-2">{h.snippet}</span>} status={labels[h.kind]}
            actions={<>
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
  const field = (key: keyof Pick<CreativeReference, "title" | "source" | "text" | "reason" | "outcome" | "production" | "quote">, label: string, rows = 0) => {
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
    {item.capture && <p className="text-sm text-muted-foreground">Saved from a chat. The first revision holds the original.</p>}
    {item.imageSource && item.imageSource === item.source && <img alt={item.title} className="max-h-64" src={"/api/context/" + encodeURIComponent(id) + "/image" + (workspace ? "?workspace=" + encodeURIComponent(workspace) : "")} />}
    {field("text", "Material", 5)}
    {field("quote", "Original words", 3)}
    {field("reason", "Why it matters", 2)}
    {field("outcome", "What happened", 2)}
    {field("production", "Production")}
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
