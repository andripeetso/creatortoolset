import { useEffect, useState } from "react";
import { placeOf, type Skill, type SkillLearning, type SkillRevision } from "@contracts/skills";
import { Card, FormDialog, ListRow, Section, SettingsSelect, markSave, saveFailed } from "@/components/settings/ui";
import { msg } from "@/components/settings/helpers";
import { Switch } from "@/components/ui/switch";
import { canChange, useMe } from "@/lib/auth";
import { restoreSkill, setSkillLearning, skillHistory } from "@/lib/skills";
import { useWorkspace } from "@/lib/workspace";

export function SkillSuggestions({ skills, learning, onChanged }: {
  skills: Skill[];
  learning?: Record<string, SkillLearning>;
  onChanged: () => Promise<void>;
}) {
  const workspace = useWorkspace(s => s.projects.find(p => p.id === s.currentProjectId));
  const writable = canChange(useMe(), "editor");
  const [busy, setBusy] = useState(false);
  if (!workspace || !learning || !writable) return null;
  const { id, name } = workspace;
  const prefs = learning[id];
  const save = async (patch: Parameters<typeof setSkillLearning>[1]) => {
    setBusy(true);
    try {
      await markSave(setSkillLearning(id, patch));
      await onChanged();
    } catch (e) {
      saveFailed(msg(e));
    } finally {
      setBusy(false);
    }
  };
  const available = skills.filter(s => placeOf(s) === "assistant" && s.on && (!s.projectIds?.length || s.projectIds.includes(id)));
  return (
    <Section id="skill-suggestions" title="Skill suggestions" className="mt-6">
      <Card>
        <ListRow title={`Suggest personal skills in ${name}`} wrap
          subtitle="Assistant can suggest changes from your repeated feedback on approved edits with an editing style. You review and save each change."
          actions={<Switch aria-label={`Suggest personal skills in ${name}`} disabled={busy} checked={!!prefs?.enabled} onCheckedChange={enabled => void save({ enabled })} />} />
        {prefs?.enabled && available.map(s => (
          <ListRow key={s.id} title={s.name} subtitle="Suggest updates to this skill" actions={
            <Switch aria-label={`Suggest updates to ${s.name}`} checked={!prefs.excluded.includes(s.id)} disabled={busy}
              onCheckedChange={on => void save({ skill: s.id, excluded: !on })} />
          } />
        ))}
      </Card>
    </Section>
  );
}

export function SkillHistory({ skill, onClose, onChanged }: { skill: Skill; onClose: () => void; onChanged: () => Promise<void> }) {
  const [versions, setVersions] = useState<SkillRevision[]>();
  const [selected, setSelected] = useState(0);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let current = true;
    skillHistory(skill.id).then(rows => { if (current) setVersions(rows); }).catch(e => { if (current) setError(msg(e)); });
    return () => { current = false; };
  }, [skill.id]);
  const version = versions?.[selected];
  const restore = async () => {
    if (!version) return;
    setBusy(true);
    try {
      await markSave(restoreSkill(skill.id, version.updatedAt, skill.updatedAt));
      await onChanged();
      onClose();
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <FormDialog open wide title={`Version history for ${skill.name}`} description="Restore the name and instructions. Current workspaces and switches stay the same."
      onOpenChange={open => !open && onClose()} submitLabel="Restore version" submitDisabled={!version} busy={busy} error={error} onSubmit={restore}>
      {!versions && !error && <p>Loading versions…</p>}
      {versions?.length === 0 && <p>No earlier versions</p>}
      {versions && version && (
        <>
          <SettingsSelect label="Earlier version" value={String(selected)} onValueChange={value => setSelected(Number(value))}
            options={versions.map((v, i) => ({ value: String(i), label: `${new Date(v.updatedAt).toLocaleString()} · ${v.name}` }))} />
          <p className="text-sm text-muted-foreground">Replaced because of this change · {version.reason}</p>
          <p className="text-sm font-medium">{version.when}</p>
          <p className="whitespace-pre-wrap break-words text-sm">{version.body}</p>
        </>
      )}
    </FormDialog>
  );
}
