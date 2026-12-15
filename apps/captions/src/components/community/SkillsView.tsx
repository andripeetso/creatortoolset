import { useEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import { FileText, Globe, History, Pencil, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  SKILL_LIMITS,
  SKILL_PLACES,
  checkSkill,
  everyProject,
  opensByLine,
  parseSkillFile,
  pickSkillFile,
  pickedByStyle,
  placeLabel,
  placeOf,
  type SharedSkill,
  type Skill,
  type SkillDraft,
  type SkillPlace,
} from "@contracts/skills";
import { isPackSkillSlot, type InstalledPack } from "@contracts/packs";
import { Link } from "react-router";
import { VideoSkillsSection } from "@/components/settings/VideoSkillsSection";
import { PageAction } from "@/components/settings/page-action";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useCachedLoad } from "@/lib/local-cache";
import { addSkill, droppedSkillFile, listSkills, removeSkill, setSharedOn, suggestedSkillWhen, updateSkill } from "@/lib/skills";
import { cn } from "@/lib/utils";
import { Card, EmptyRow, ErrorRow, FormDialog, ListRow, LoadingRow, RowMenu, Section, SettingsSelect, markSave, saveFailed } from "@/components/settings/ui";
import { msg } from "@/components/settings/helpers";
import { SkillHistory, SkillSuggestions } from "./PersonalSkills";
import { ProjectsPicker } from "./ProjectsPicker";
import { PublishDialog } from "./PublishDialog";
import { AutomaticUpdates, PackUpdateButton } from "./PackActions";
import { useInstalledPacks } from "./useCommunityData";

/** A dropped or chosen file as a draft. Only its text is read: its name, the line that says when to use it, and its body (parseSkillFile). */
async function draftOf(file: File | null): Promise<SkillDraft | { error: string }> {
  if (!file) return { error: "No skill file found: drop a text file, or a folder with a SKILL.md in it." };
  if (file.size > SKILL_LIMITS.file * 4) return { error: "That file is too long to be a skill." };
  return parseSkillFile(await file.text(), file.name);
}
/** The most recent choice wins, including the time spent finding a file in a dropped folder. */
function useSkillImport(accept: (draft: SkillDraft) => void, fail: (message: string) => void) {
  const request = useRef(0);
  const [reading, setReading] = useState(false);
  useEffect(() => () => { request.current++; }, []);
  const take = async (file: File | null | Promise<File | null>) => {
    const ticket = ++request.current;
    setReading(true);
    try {
      const result = await draftOf(await file);
      if (request.current !== ticket) return;
      if ("error" in result) fail(result.error);
      else accept(result);
    } catch {
      if (request.current === ticket) fail("Could not read the file.");
    } finally {
      if (request.current === ticket) setReading(false);
    }
  };
  return { take, reading };
}

const hasFiles = (e: DragEvent) => e.dataTransfer.types.includes("Files");

/**
 * Settings → Skills: one list of every skill, each tagged with where it is used. The person's own first (tag, switch,
 * projects, edit, publish, remove), then the ones their packs and the server's plug-ins bring (a source line and a
 * switch). An Editor skill has no switch: an editing style picks it. A file dropped on the list opens a draft with its
 * text in the fields: `className` gives that drop its room where the list is the whole page. A tool's page in Settings →
 * Tools lists only its own places (`places`).
 */
export function SkillsView({ places = SKILL_PLACES, className }: { places?: readonly SkillPlace[]; className?: string } = {}) {
  // own: this window's saves read the list again too, and a pack installed here brings its skills
  const data = useCachedLoad("/api/skills", listSkills, { topic: ["skills", "packs", "pack-catalog"], own: true });
  const downloads = useInstalledPacks(data.data?.shared?.some(s => s.source === "community") ?? false);
  const [editing, setEditing] = useState<{ skill?: Skill; draft?: SkillDraft } | null>(null);
  const [history, setHistory] = useState<Skill | null>(null);
  const [publishing, setPublishing] = useState<Skill | null>(null);
  const [over, setOver] = useState(false);
  const reload = () => data.refreshAfterWrite().catch(() => {});
  const own = (data.data?.skills ?? []).filter(s => places.includes(placeOf(s)));
  const incoming = useSkillImport(read => {
    const matches = own.filter(s => s.name.trim().toLowerCase() === read.name.trim().toLowerCase());
    setEditing({ skill: matches.length === 1 ? matches[0] : undefined, draft: read });
  }, message => toast.error(message));
  const drop = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    setOver(false);
    void incoming.take(droppedSkillFile(e.dataTransfer, pickSkillFile));
  };
  if (!data.data)
    return <Card>{data.error ? <ErrorRow title="Could not load skills" detail={data.error} retry={() => void reload()} /> : <LoadingRow />}</Card>;
  const shared = (data.data.shared ?? []).filter((s) => places.includes(s.place));
  const reloadDownloads = async () => {
    await Promise.all([reload(), downloads.refreshAfterWrite().catch(() => {})]);
  };
  const showVideo = places.includes("editor.script");
  // on a tool's own page with one place the tag would only say the page's name again
  const tagOf = (p: SkillPlace) => (places.length > 1 ? placeLabel(p) : undefined);
  return (
    <>
      <div
        onDragOver={(e) => {
          if (!hasFiles(e)) return;
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={drop}
        className={cn("rounded-lg", className, over && "outline-dashed outline-2 outline-offset-4 outline-ring")}
      >
        {places.includes("assistant") && (
          <PageAction><Button size="sm" variant="outline" asChild><Link to="/community/skills">Browse Community</Link></Button></PageAction>
        )}
        <Section
          title="Skills"
          action={
            <Button size="xs" variant="ghost" onClick={() => setEditing({})} aria-label="Add a skill">
              <Plus className="size-3" /> Add
            </Button>
          }
        >
          <Card>
            {own.length === 0 && shared.length === 0 && <EmptyRow title={showVideo ? "No added skills" : "No skills"} />}
            {own.map((s) => (
              <OwnRow key={s.id} skill={s} tag={tagOf(placeOf(s))} onEdit={() => setEditing({ skill: s })} onHistory={() => setHistory(s)} onPublish={() => setPublishing(s)} onChanged={reload} />
            ))}
            {shared.map((s, i) => {
              // A pack's skills are consecutive. Offer one update control per download in this view.
              const id = s.source === "community" ? s.id.split(":")[1] : undefined;
              const first = id && !shared[i - 1]?.id.startsWith(`pack:${id}:`);
              const pack = first ? downloads.installed?.find(p => p.id === id) : undefined;
              const latest = pack && downloads.updates.find(u => u.id === id)?.latest;
              return <SharedRow key={s.id} skill={s} tag={tagOf(s.place)} onChanged={reload} pack={pack} latest={latest} reload={reloadDownloads} />;
            })}
          </Card>
        </Section>
        {places.includes("assistant") && <SkillSuggestions skills={own} learning={data.data.learning} onChanged={reload} />}
        {showVideo && (
          <VideoSkillsSection settings={data.data.video ?? {}} onSaved={(video) => data.set(old => old ? { ...old, video } : old)} />
        )}
      </div>
      {editing && (
        <SkillDialog
          key={editing.skill?.id ?? "new"}
          places={places}
          initial={editing.skill ?? null}
          draft={editing.draft}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void reload();
          }}
        />
      )}
      {history && <SkillHistory skill={history} onClose={() => setHistory(null)} onChanged={reload} />}
      {publishing && <PublishDialog item={{ kind: "skill", id: publishing.id, defaultName: publishing.name }} onClose={() => setPublishing(null)} />}
    </>
  );
}

/** A skill's name with the tag that says where it is used. */
const named = (name: string, tag?: string) => (
  <span className="flex min-w-0 items-center gap-2">
    <span className="truncate">{name}</span>
    {tag && (
      <Badge variant="secondary" className="shrink-0 font-normal">
        {tag}
      </Badge>
    )}
  </span>
);

function OwnRow({ skill: s, tag, onEdit, onHistory, onPublish, onChanged }: { skill: Skill; tag?: string; onEdit: () => void; onHistory: () => void; onPublish: () => void; onChanged: () => Promise<void> }) {
  const place = placeOf(s);
  const save = (patch: Parameters<typeof updateSkill>[1]) => markSave(updateSkill(s, patch)).then(onChanged).catch((e) => saveFailed(msg(e)));
  return (
    <ListRow
      icon={<FileText />}
      title={named(s.name, tag)}
      subtitle={s.when || (pickedByStyle(place) ? "Used through an editing style" : undefined)}
      // under the text, not beside it: on a phone the row's right end has room for the switch and the menu only
      status={everyProject(place) ? undefined : <ProjectsPicker value={s.projectIds ?? []} onChange={(ids) => void save({ projectIds: ids.length ? ids : null })} />}
      actions={
        <>
          {!pickedByStyle(place) && <Switch checked={s.on} onCheckedChange={(on) => void save({ on })} aria-label={`Turn ${s.name} on or off`} />}
          <RowMenu
            label={`More for ${s.name}`}
            items={[
              { label: "Edit", icon: <Pencil />, onSelect: onEdit },
              { label: "Version history", icon: <History />, onSelect: onHistory },
              ...(isPackSkillSlot(place) ? [{ label: "Publish to Community", icon: <Globe />, onSelect: onPublish }] : []),
              {
                label: "Delete",
                icon: <Trash2 />,
                destructive: true,
                confirm: { title: `Delete "${s.name}"?` },
                onSelect: () => removeSkill(s).then(onChanged),
              },
            ]}
          />
        </>
      }
    />
  );
}

function SharedRow({ skill: s, tag, onChanged, pack, latest, reload }: {
  skill: SharedSkill; tag?: string; onChanged: () => Promise<void>;
  pack?: InstalledPack; latest?: string | null; reload: () => Promise<void>;
}) {
  return (
    <ListRow
      icon={<FileText />}
      title={named(s.name, tag)}
      subtitle={`${s.source === "community" ? "Community" : "Plug-in"}: ${s.from}${pack ? ` · v${pack.version}${latest ? ` → v${latest}` : ""}` : ""}`}
      wrap={!!pack}
      status={pack && <AutomaticUpdates installed={pack} latest={latest} reload={reload} />}
      actions={<>
        {pack && <PackUpdateButton id={pack.id} installed={pack} latest={latest} reload={reload} />}
        {!pickedByStyle(s.place) && (
          <Switch checked={s.on} onCheckedChange={(on) => void markSave(setSharedOn(s.id, on)).then(onChanged).catch((e) => saveFailed(msg(e)))} aria-label={`Turn ${s.name} on or off`} />
        )}
      </>}
    />
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0 space-y-1.5">
      <div className="text-xs font-medium text-foreground">{label}</div>
      {children}
    </div>
  );
}

function importedDraft(read: SkillDraft, initial: Skill | null, typedWhen = ""): SkillDraft {
  const when = typedWhen || read.when || initial?.when || suggestedSkillWhen(read.name, read.body);
  return { ...read, when };
}

/** Add or edit one skill, and tag where it is used. A dropped or chosen file fills the fields; what is saved is what the fields show. */
function SkillDialog({ places, initial, draft, onClose, onSaved }: { places: readonly SkillPlace[]; initial: Skill | null; draft?: SkillDraft; onClose: () => void; onSaved: () => void }) {
  const [d, setD] = useState<SkillDraft>(() => draft ? importedDraft(draft, initial) : { name: initial?.name ?? "", when: initial?.when ?? "", body: initial?.body ?? "" });
  const typedWhen = useRef("");
  const [place, setPlace] = useState<SkillPlace>(() => (initial ? placeOf(initial) : places[0]!));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const byLine = opensByLine(place);
  const set = (patch: Partial<SkillDraft>) => {
    setError(null);
    if (patch.when !== undefined) typedWhen.current = patch.when;
    setD((cur) => ({ ...cur, ...patch }));
  };

  const { take, reading } = useSkillImport(read => {
    setError(null);
    const manual = typedWhen.current;
    setD(cur => importedDraft({ ...read, name: read.name || cur.name }, initial, manual));
  }, setError);
  const drop = (e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setOver(false);
    if (!busy) void take(droppedSkillFile(e.dataTransfer, pickSkillFile));
  };

  const submit = async () => {
    const checked = checkSkill(d, place);
    if ("error" in checked) return setError(checked.error);
    setBusy(true);
    try {
      if (initial) await updateSkill(initial, { ...checked.skill, ...(place !== placeOf(initial) ? { place } : {}) });
      else if (!(await addSkill({ ...checked.skill, place })).on) toast(`Saved and turned off: ${SKILL_LIMITS.perTurn} skills are already on here`);
      onSaved();
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <FormDialog open onOpenChange={(open) => !open && onClose()} title={initial?.name ?? "New skill"} submitLabel={initial ? "Save" : "Add skill"} onSubmit={submit} busy={busy || reading} error={error} wide>
      <div
        onDragOver={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={drop}
        className={cn("space-y-3 rounded-lg", over && "outline-dashed outline-2 outline-offset-4 outline-ring")}
      >
        {draft && initial && <p className="text-sm">This file matches your skill “{initial.name}”. Review the text before saving. Save updates the existing skill.</p>}
        <Field label="Name">
          <Input value={d.name} onChange={(e) => set({ name: e.target.value })} maxLength={SKILL_LIMITS.name} aria-label="Name" className="h-8" />
        </Field>
        {places.length > 1 && (
          <Field label="Tool">
            <SettingsSelect
              label="Tool"
              value={place}
              onValueChange={(v) => {
                setError(null);
                setPlace(v as SkillPlace);
              }}
              options={places.map((p) => ({ value: p, label: placeLabel(p) }))}
            />
          </Field>
        )}
        {byLine && (
          <Field label="When to use it">
            <Input value={d.when} onChange={(e) => set({ when: e.target.value })} maxLength={SKILL_LIMITS.when} aria-label="When to use it" className="h-8" />
          </Field>
        )}
        <Field label="Skill">
          <Textarea value={d.body} onChange={(e) => set({ body: e.target.value })} rows={12} aria-label="Skill" className="font-mono text-xs" />
        </Field>
        <input
          ref={picker}
          type="file"
          accept=".md,.markdown,.txt,text/markdown,text/plain"
          hidden
          onChange={(e) => {
            void take(e.target.files?.[0] ?? null);
            e.target.value = "";
          }}
        />
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => picker.current?.click()}>
          Choose file
        </Button>
      </div>
    </FormDialog>
  );
}
