import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ChevronRight, Loader2, Send } from "lucide-react";
import { destinationName, type BatchResult, type BatchPlan } from "@contracts/social";
import type { PublishAccount } from "@contracts/publish";
import { Button } from "@/components/ui/button";
import { social, when } from "../social/shared";
import { plansFor, audience, zone, type Row } from "./review";

type Props = {
  rows: Row[];
  accounts: PublishAccount[];
  back: (id?: string) => void;
  busy: boolean;
  onBusy: (busy: boolean) => void;
  onSent: (posts: (BatchPlan & { id: string })[]) => void;
};

export function ReviewPlan({ rows, accounts, back, busy, onBusy, onSent }: Props) {
  const [plans] = useState(() => plansFor(rows));
  const [checked, setChecked] = useState<BatchResult>();
  const [error, setError] = useState("");
  const [check, setCheck] = useState(0);
  const sending = useRef(false);
  const alive = useRef(false);
  useEffect(() => {
    alive.current = true;
    const controller = new AbortController();
    setChecked(undefined);
    setError("");
    social<BatchResult>("/batch", { plans }, controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setChecked(data);
      },
      (e) => {
        if (!controller.signal.aborted) setError(e.message);
      },
    );
    return () => {
      alive.current = false;
      controller.abort();
    };
  }, [plans, check]);

  const ready = checked?.results.length === plans.length && !!plans.length && !checked.results.some((r) => r.error);
  async function send() {
    if (!ready || sending.current) return;
    sending.current = true;
    onBusy(true);
    try {
      const reply = await social<BatchResult>("/batch", {
        plans,
        confirm: true,
      });
      if (!alive.current) return;
      if (reply.results.some((r) => r.error)) {
        setChecked(reply);
        return;
      }
      if (reply.results.length !== plans.length || reply.results.some((r) => !r.id)) throw new Error("Could not verify the posts.");
      onSent(plans.map((p, i) => ({ ...p, id: reply.results[i].id! })));
    } catch (e) {
      if (alive.current) {
        setChecked(undefined);
        setError((e instanceof Error ? e.message : "Could not confirm the posts.") + " Check the social calendar before retrying.");
      }
    } finally {
      sending.current = false;
      if (alive.current) onBusy(false);
    }
  }
  const firstError = checked?.results.findIndex((r) => !!r.error) ?? -1;
  const now = plans.filter((p) => !p.at).length;
  const later = plans.length - now;
  const action = [now && "Publish " + now + " now", later && (now ? "schedule " : "Schedule ") + later].filter(Boolean).join(" and ");
  const labels = new Map(accounts.map((a) => [a.key, destinationName(a)]));
  const byId = new Map(rows.map((row) => [row.entry.id, row]));
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-3 border-b px-4 py-3">
        <Button size="sm" variant="outline" disabled={busy} onClick={() => back()}>
          <ArrowLeft />
          Back to review
        </Button>
        <p className="text-sm font-medium">
          {plans.length} planned {plans.length === 1 ? "post" : "posts"}
        </p>
        <p className="text-xs text-muted-foreground">Times in {zone}. Keep the server running for scheduled posts.</p>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {plans.map((p, i) => {
          const row = byId.get(p.pieceId)!;
          const problem = checked?.results[i]?.error;
          return (
            <button
              key={i}
              className="grid w-full grid-cols-[2.5rem_1fr_auto] items-center gap-x-4 gap-y-1 border-b px-5 py-3 text-left text-sm hover:bg-muted sm:grid-cols-[2.5rem_1fr_1fr_1fr_auto]"
              disabled={busy}
              onClick={() => back(p.pieceId)}
            >
              <img
                alt=""
                className="row-span-2 h-14 w-10 rounded bg-muted object-cover"
                src={"/api/library/media/" + encodeURIComponent(p.versionId) + "/thumb"}
              />
              <span className="min-w-0 break-words font-medium">
                {row.video.title}
                <span className="block text-xs font-normal text-muted-foreground">{row.video.label}</span>
              </span>
              <span className="max-sm:col-start-2">
                {labels.get(p.account) ?? p.handle}
                <span className="block text-xs text-muted-foreground">{audience(p.trial)}</span>
              </span>
              <span className="max-sm:col-start-2">{p.at ? when(p.at) : "Publish now"}</span>
              <ChevronRight className="size-4 max-sm:col-start-3 max-sm:row-start-1" />
              <span className="col-start-2 -col-end-1 whitespace-pre-wrap break-words text-muted-foreground">
                {p.caption || "No post description"}
              </span>
              {problem && (
                <span role="alert" className="col-start-2 -col-end-1 text-red-600 dark:text-red-400">
                  {problem}
                </span>
              )}
            </button>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-3 border-t px-4 py-3">
        <div className="mr-auto text-sm" aria-live="polite">
          {error ||
            (!checked
              ? "Checking videos, accounts and times…"
              : ready
                ? "Only these posts will be sent."
                : "No posts were sent. Select a row to fix the issue.")}
        </div>
        {firstError >= 0 && (
          <Button variant="outline" onClick={() => back(plans[firstError].pieceId)}>
            Fix first issue
          </Button>
        )}
        {(error || (checked && !ready)) && (
          <Button variant="outline" onClick={() => setCheck((n) => n + 1)}>
            Check again
          </Button>
        )}
        <Button disabled={!!error || busy || !ready} onClick={() => void send()}>
          {busy || (!checked && !error) ? <Loader2 className="animate-spin" /> : <Send />}
          {action}
        </Button>
      </div>
    </div>
  );
}
