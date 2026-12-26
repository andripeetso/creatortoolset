import { useState } from "react";
import { Check, CircleHelp, Loader2, X } from "lucide-react";
import type { AssistantConfirm, AssistantView } from "@contracts/assistant";
import { answerConfirm, undoSkillSave } from "@/lib/assistant";
import { undoable } from "@/lib/undo";
import { FormDialog } from "@/components/settings/ui";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { SKILL_LIMITS } from "@contracts/skills";
import { cn } from "@/lib/utils";

/**
 * What the assistant asks before it deletes, publishes or sends something: the question, and Yes / No. Yes does it
 * (the server runs it as the person) and the card then says how it went; No drops it. The card stays in the chat.
 */
export function ConfirmCards({ confirms, onView }: { confirms?: AssistantConfirm[]; onView: (v: AssistantView) => void }) {
  if (!confirms?.length) return null;
  return (
    <ul className="my-1.5 space-y-1.5">
      {confirms.map((q) => (
        <Confirm key={q.id} q={q} onView={onView} />
      ))}
    </ul>
  );
}

function Confirm({ q, onView }: { q: AssistantConfirm; onView: (v: AssistantView) => void }) {
  const [review, setReview] = useState(false);
  const [when, setWhen] = useState(q.skill?.draft.when ?? "");
  const [body, setBody] = useState(q.skill?.draft.body ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async (yes: boolean) => {
    setError(null);
    setBusy(true);
    const r = await answerConfirm(q.id, yes, yes && q.skill ? { when, body } : undefined);
    setBusy(false);
    if (!r.ok) return setError(r.error);
    if (yes && q.skill) {
      undoable(q.skill.before ? "skill updated" : "skill added", () => undoSkillSave(q.id));
      setReview(false);
    }
    onView(r.data);
  };
  const waiting = q.status === "waiting";
  return (
    <li
      className={cn(
        "rounded-xl border bg-background/60 px-3 py-2 motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1 motion-safe:duration-300",
        waiting ? "border-[color-mix(in_srgb,var(--tint)_60%,transparent)]" : "border-border",
      )}
    >
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted text-[var(--tint)]">
          <CircleHelp className="size-3.5" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="max-h-64 overflow-y-auto text-sm font-medium whitespace-pre-wrap break-words text-foreground">{q.question}</p>
          {q.skill && <p className="text-xs text-muted-foreground">{q.skill.suggested ? "Suggestion" : "Personal skill"} · {q.skill.scope}</p>}
          {q.skill && waiting && review && (
            <FormDialog open wide title={q.question} description={`Personal Assistant skill · ${q.skill.scope}`}
              onOpenChange={setReview} submitLabel="Save skill" onSubmit={() => send(true)} busy={busy} error={error}>
              <p className="text-sm">{q.skill.reason}</p>
              <div className="space-y-1 text-sm text-muted-foreground">
                <p>{q.skill.suggested ? "Your feedback on two approved edits" : "Your message"}</p>
                {q.skill.quotes.map((quote, i) => <blockquote className="border-l-2 pl-3" key={i}>“{quote}”</blockquote>)}
              </div>
              {q.skill.before && (
                <details className="text-sm">
                  <summary className="cursor-pointer font-medium">Current instructions</summary>
                  <p className="mt-2">{q.skill.before.when}</p>
                  <p className="mt-2 whitespace-pre-wrap break-words">{q.skill.before.body}</p>
                </details>
              )}
              <label className="block space-y-1 text-sm">When to use it
                <Input required value={when} maxLength={SKILL_LIMITS.when} onChange={e => setWhen(e.target.value)} />
              </label>
              <label className="block space-y-1 text-sm">Proposed instructions
                <Textarea required className="min-h-40 max-h-[40vh]" value={body} maxLength={SKILL_LIMITS.body} onChange={e => setBody(e.target.value)} />
              </label>
            </FormDialog>
          )}
          {waiting ? (
            <div className="mt-2 flex items-center gap-1.5">
              <button
                type="button"
                disabled={busy}
                onClick={() => q.skill ? setReview(true) : void send(true)}
                className="rounded-full bg-[var(--tint)] px-3.5 py-1 text-xs font-medium text-white transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tint)] focus-visible:ring-offset-1 disabled:opacity-60"
              >
                {q.skill ? "Review skill" : q.yes ?? "Yes"}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void send(false)}
                className="rounded-full border px-3.5 py-1 text-xs font-medium transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tint)] disabled:opacity-60"
              >
                {q.no ?? "No"}
              </button>
              {busy && <Loader2 className="size-3.5 animate-spin text-muted-foreground" aria-label="Working" />}
            </div>
          ) : (
            <p className="mt-1.5 flex items-start gap-1 text-xs text-muted-foreground">
              {q.status === "done" ? (
                <>
                  <Check className="size-3.5 shrink-0 text-emerald-500" /> {q.skill ? q.result : q.doneLabel ?? "Done"}
                </>
              ) : q.status === "no" ? (
                <>Skipped</>
              ) : (
                <>
                  <X className="size-3.5 shrink-0 text-destructive" /> <span className="text-destructive">{q.result || "Failed"}</span>
                </>
              )}
            </p>
          )}
          {error && !review && <p className="mt-1 text-xs text-destructive">{error}</p>}
        </div>
      </div>
    </li>
  );
}
