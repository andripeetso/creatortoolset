import { useState } from "react";
import { BookOpen, Pencil, RotateCcw } from "lucide-react";
import type { EditFormat } from "@contracts/editor-policy";
import {
  VIDEO_FIELDS, videoFields, videoFieldText, videoSkills, VIDEO_SKILLS,
  type VideoField, type VideoOverrides, type VideoSettings,
} from "@contracts/video-skills";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { canChange, useMe } from "@/lib/auth";
import { confirmDialog } from "@/lib/dialogs";
import { resetVideoSkills, updateVideoSkill } from "@/lib/skills";
import { msg } from "./helpers";
import { Card, FormDialog, ListRow, markSave, saveFailed, Section } from "./ui";

export function VideoSkillsSection({ settings, onSaved }: { settings: VideoSettings; onSaved: (settings: VideoSettings) => void }) {
  const writable = canChange(useMe(), "editor");
  const [editing, setEditing] = useState<EditFormat>();
  const [busy, setBusy] = useState(false);

  const change = async (save: () => Promise<VideoSettings>) => {
    setBusy(true);
    try {
      onSaved(await markSave(save()));
    } catch (e) {
      saveFailed(msg(e));
    } finally {
      setBusy(false);
    }
  };

  const reset = async (format?: EditFormat) => {
    const ok = await confirmDialog({
      title: format ? `Reset ${VIDEO_SKILLS[format].name}?` : "Reset all built-in skills?",
      body: format
        ? "This restores the original instructions and turns the skill on."
        : "This restores the built-in instructions and turns all built-in skills on. Personal and installed skills stay unchanged.",
      ok: "Reset",
    });
    if (ok) await change(() => resetVideoSkills(format));
  };

  return (
    <Section id="video-skills" title="Built-in video skills" className="mt-6" action={
      writable && Object.keys(settings).length > 0 && (
        <Button size="xs" variant="ghost" disabled={busy} onClick={() => void reset()}>
          <RotateCcw className="size-3" /> Reset all
        </Button>
      )
    }>
      <p className="text-sm text-muted-foreground">The Editor chooses by video format, or you can select a skill with / in Assistant. Built-in skills update automatically with the app and keep your edits.</p>
      <Card>
        {videoSkills.map(({ id, format, name, when }) => {
          const changes = settings[format];
          const edited = videoFields.some(f => changes?.[f] !== undefined);
          return (
            <ListRow key={id} title={name} subtitle={when} status={edited ? "Edited" : undefined} wrap
              actions={
                <>
                  {writable && changes && (
                    <Button variant="ghost" size="icon-sm" aria-label={`Reset ${name}`} title="Reset to default" disabled={busy} onClick={() => void reset(format)}>
                      <RotateCcw className="size-4" />
                    </Button>
                  )}
                  <Button variant="ghost" size="icon-sm" aria-label={`${writable ? "Edit" : "View"} ${name}`} title={writable ? "Edit skill" : "View skill"}
                    disabled={busy} onClick={() => setEditing(format)}>
                    {writable ? <Pencil className="size-4" /> : <BookOpen className="size-4" />}
                  </Button>
                  <Switch checked={changes?.on !== false} disabled={!writable || busy} aria-label={`Turn ${name} on or off`}
                    onCheckedChange={(on) => void change(() => updateVideoSkill(format, { on }))} />
                </>
              }
            />
          );
        })}
      </Card>
      {editing && <VideoSkillDialog key={editing} writable={writable} format={editing} overrides={settings[editing]} onClose={() => setEditing(undefined)} onSaved={onSaved} />}
    </Section>
  );
}

function VideoSkillDialog({ format, overrides, onClose, onSaved, writable }: {
  writable: boolean;
  format: EditFormat; overrides?: VideoOverrides; onClose: () => void; onSaved: (settings: VideoSettings) => void;
}) {
  const fields = videoFields.filter(f => videoFieldText(format, f) !== undefined);
  const [draft, setDraft] = useState<Partial<Record<VideoField, string>>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    if (!writable || !Object.keys(draft).length) return onClose();
    setBusy(true);
    try {
      onSaved(await updateVideoSkill(format, draft));
      onClose();
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <FormDialog open onOpenChange={(open) => !open && !busy && onClose()} title={VIDEO_SKILLS[format].name}
      description={writable ? "Changes apply across workspaces on this account." : undefined} submitLabel={writable ? "Save" : "Close"} onSubmit={submit} busy={busy} error={error} wide>
      {fields.map((field) => (
        <label key={field} className="block space-y-1.5 text-xs font-medium">
          <span>{VIDEO_FIELDS[field]}</span>
          <Textarea value={draft[field] ?? overrides?.[field] ?? videoFieldText(format, field)}
            rows={field === "prepare" || field === "narration" ? 8 : 4}
            disabled={busy} readOnly={!writable} required aria-label={VIDEO_FIELDS[field]} className="text-sm font-normal"
            onChange={(e) => { setError(null); setDraft({ ...draft, [field]: e.target.value }); }} />
        </label>
      ))}
    </FormDialog>
  );
}
