import { useState } from "react";
import { MessageSquareReply, Pause, Play, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { matchesComment, type RecentPost, type ReplyRule, type RuleInput } from "@contracts/social";
import { Alert, card, input, muted, social, useAction, useReport, when, type Panel } from "./shared";

export function Replies({ home, account, editable, refresh }: Panel) {
  const rules = home.rules.filter((r) => r.account === account || !home.accounts.some((a) => a.key === r.account));
  const [editing, setEditing] = useState<ReplyRule | true>();
  const toggle = useAction();
  const [draft, setDraft] = useState<RuleInput>();
  function begin(r?: ReplyRule) {
    setEditing(r ?? true);
    setDraft({ account, post: r?.post ?? "", keywords: r?.keywords ?? "", message: r?.message ?? "", enabled: false });
  }
  return (
    <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_24rem]">
      <section className="min-w-0 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <p className={muted}>Send one private reply when a new comment contains a keyword. The server checks about once a minute.</p>
          {editable && account && !editing && (
            <Button size="sm" onClick={() => begin()}>
              <Plus /> New rule
            </Button>
          )}
        </div>
        {home.accounts.find((a) => a.key === account)?.messaging === false && (
          <p className={muted}>
            Private replies need message access.{" "}
            <a href="/settings/connectors" className="underline">
              Social accounts
            </a>
          </p>
        )}
        <Alert error={toggle.error} />
        {!rules.length && !editing && (
          <div className="space-y-3 rounded-xl border border-dashed p-8 text-center">
            <MessageSquareReply className="mx-auto text-muted-foreground" />
            <h2 className="font-medium">Turn a comment into a conversation</h2>
            <p className={muted}>For example, invite people to comment “GUIDE” and send them the link privately.</p>
          </div>
        )}
        {rules.map((r) => {
          const connected = account === r.account;
          return (
            <article key={r.id} className={card}>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="mr-auto break-words font-semibold">{r.keywords}</h2>
                <span className={r.since ? "text-sm text-emerald-600" : muted}>{r.since ? "Active" : "Paused"}</span>
                {editable && !editing && (
                  <>
                    {connected && (
                      <Button variant="outline" size="sm" disabled={toggle.busy} onClick={() => begin(r)}>
                        Edit
                      </Button>
                    )}
                    {(connected || r.since) && (
                      <Button
                        size="sm"
                        variant={r.since ? "outline" : "default"}
                        disabled={toggle.busy}
                        onClick={() =>
                          void toggle.run(() => social("/rules", { id: r.id, revision: r.revision, rule: { ...r, enabled: !r.since } }), refresh)
                        }
                      >
                        {r.since ? (
                          <>
                            <Pause /> Pause
                          </>
                        ) : (
                          <>
                            <Play /> Enable replies
                          </>
                        )}
                      </Button>
                    )}
                  </>
                )}
              </div>
              <p className={muted}>
                {connected ? "" : "Account disconnected · "}
                {r.post ? "Post " + r.post : "Latest 25 posts"}
              </p>
              <p className="whitespace-pre-wrap break-words rounded-lg bg-muted/60 p-3 text-sm">{r.message}</p>
              <p className={muted}>
                {r.sent} sent · {r.failed} unconfirmed or failed{r.lastSent && " · Last sent " + when(r.lastSent)}
              </p>
              {r.checked && <p className={muted}>Last checked {when(r.checked)}</p>}
              <Alert error={r.error ?? r.lastError ?? undefined} />
            </article>
          );
        })}
      </section>
      {editing && draft && editable ? (
        <RuleEditor
          initial={draft}
          existing={editing === true ? undefined : editing}
          close={() => {
            setEditing(undefined);
            refresh();
          }}
        />
      ) : (
        <aside className={card}>
          <h2 className="font-medium">How matching works</h2>
          <p className={muted}>Use whole words or phrases. “Guide” matches “GUIDE please!” and skips “guidelines”.</p>
          <p className={muted}>A rule for a specific post takes priority. If several match, the oldest matching rule sends the reply.</p>
          <p className={muted}>Enabling starts with new comments. Pausing leaves existing messages and comments in place.</p>
        </aside>
      )}
    </div>
  );
}

function RuleEditor({ initial, existing, close }: { initial: RuleInput; existing?: ReplyRule; close: () => void }) {
  const [rule, setRule] = useState(initial);
  const [sample, setSample] = useState("");
  const posts = useReport<RecentPost[]>("/posts?account=" + encodeURIComponent(rule.account));
  const save = useAction();
  const match = matchesComment(rule.keywords, sample);
  return (
    <fieldset className={card} disabled={save.busy}>
      <h2 className="font-medium">{existing ? "Edit rule" : "New rule"}</h2>
      <label className="block text-sm">
        Watch
        <select autoFocus className={input} value={rule.post} onChange={(e) => setRule({ ...rule, post: e.target.value })}>
          <option value="">Latest 25 posts</option>
          {rule.post && !posts.data?.some((p) => p.id === rule.post) && <option value={rule.post}>Post {rule.post}</option>}
          {posts.data?.map((p) => (
            <option key={p.id} value={p.id}>
              {p.title}
            </option>
          ))}
        </select>
      </label>
      <Alert error={posts.error} />
      <label className="block text-sm">
        Keywords or phrases, separated by commas
        <input
          className={input}
          value={rule.keywords}
          placeholder="Guide, free guide"
          onChange={(e) => setRule({ ...rule, keywords: e.target.value })}
        />
      </label>
      <label className="block text-sm">
        Private reply
        <textarea
          rows={4}
          className={input}
          value={rule.message}
          placeholder="Here’s the guide you asked for…"
          onChange={(e) => setRule({ ...rule, message: e.target.value })}
        />
      </label>
      <label className="block text-sm">
        Test a comment
        <input className={input} placeholder="GUIDE please!" value={sample} onChange={(e) => setSample(e.target.value)} />
      </label>
      <p className={muted} role="status">
        {!sample ? "Testing sends nothing." : match ? "Matches · " + rule.message : "No match"}
      </p>
      {existing?.since && <p className={muted}>Saving pauses the rule. Enable it again when you’re ready.</p>}
      <Alert error={save.error} />
      <div className="flex justify-end gap-2">
        <Button variant="outline" onClick={close}>
          Discard
        </Button>
        <Button
          disabled={!rule.keywords.trim() || !rule.message.trim()}
          onClick={() => void save.run(() => social("/rules", { rule, id: existing?.id, revision: existing?.revision }), close)}
        >
          Save paused
        </Button>
      </div>
    </fieldset>
  );
}
