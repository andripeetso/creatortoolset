import { useState } from "react";
import { Button } from "@/components/ui/button";
import { destinationName, matchesComment, type RecentPost, type ReplyRule } from "@contracts/social";
import { useClock } from "./PublisherClock";
import { Alert, card, input, muted, social, useAction, useReport, type Panel } from "./shared";

const panel = card + " dark:bg-zinc-900 dark:border-zinc-700";
const example = "Here’s the guide you asked for. Thanks for following along!";
const live = "text-emerald-700 dark:text-emerald-300";

export function Replies({ home, account, editable, refresh }: Panel) {
  const { when } = useClock();
  const rules = home.rules.filter((r) => r.account === account || !home.accounts.some((a) => a.key === r.account));
  const [editing, setEditing] = useState<ReplyRule | "new" | "example">();
  const toggle = useAction();
  const profile = home.accounts.find((a) => a.key === account);
  const canSend = profile && profile.messaging !== false;
  const name = profile && destinationName(profile);
  const starter = !rules.length && !editing;
  return (
    <section className="mx-auto max-w-6xl space-y-4">
      {profile?.messaging === false && (
        <p className="rounded-lg bg-amber-500/10 p-3 text-sm">
          To send private replies, give {name} message access in{" "}
          <a href="/settings/connectors" className="underline">
            Social accounts
          </a>
          .
        </p>
      )}
      <Alert error={toggle.error} />
      {editing && editable && name ? (
        <RuleEditor
          name={name}
          exampleMode={editing === "example"}
          existing={typeof editing === "object" ? editing : undefined}
          account={account}
          close={() => setEditing(undefined)}
          refresh={refresh}
        />
      ) : starter ? (
        <div className={panel + " grid items-center gap-6 !space-y-0 md:grid-cols-2 sm:!p-8"}>
          <div className="space-y-4">
            <h2 className="text-xl font-semibold tracking-tight">Send a private message from a comment</h2>
            <p className="text-sm leading-relaxed">
              Invite people to comment a word like “guide” on a post. When a new comment matches, {name ?? "your account"} sends one
              private reply with your message or link.
            </p>
            {editable && account && (
              <div className="flex flex-wrap gap-2">
                <Button onClick={() => setEditing("example")}>Try this example</Button>
                <Button variant="outline" onClick={() => setEditing("new")}>
                  Start from scratch
                </Button>
              </div>
            )}
            <p className={muted}>Try a comment before saving. Replies stay paused until you turn them on.</p>
          </div>
          <div className="space-y-3 rounded-xl bg-muted/60 p-5">
            <h3 className="text-sm font-medium">Example conversation</h3>
            <Conversation comment="Guide please!" reply={example} />
          </div>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className={muted}>Each matching comment gets one private message. New comments are checked about once a minute.</p>
            {editable && account && (
              <Button disabled={toggle.busy} onClick={() => setEditing("new")}>
                New rule
              </Button>
            )}
          </div>
          {rules.map((r) => {
            const connected = account === r.account;
            return (
              <article key={r.id} className={panel}>
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={
                      "rounded-full px-2 py-1 text-xs font-medium " +
                      (r.since ? "bg-emerald-500/10 " + live : "bg-muted text-muted-foreground")
                    }
                  >
                    {r.since ? "Active" : "Paused"}
                  </span>
                  <p className={"mr-auto " + muted}>
                    {connected ? name : "Account disconnected"} · {r.post ? "Post " + r.post : "Latest 25 posts"}
                  </p>
                  {editable && connected && (
                    <Button variant="outline" size="sm" disabled={toggle.busy} onClick={() => setEditing(r)}>
                      Edit and test
                    </Button>
                  )}
                  {editable && (connected || r.since) && (
                    <Button
                      size="sm"
                      variant={r.since ? "outline" : "default"}
                      disabled={toggle.busy || (!r.since && !canSend)}
                      onClick={() =>
                        void toggle.run(
                          () =>
                            social("/rules", {
                              id: r.id,
                              revision: r.revision,
                              rule: {
                                account: r.account,
                                keywords: r.keywords,
                                post: r.post,
                                message: r.message,
                                enabled: !r.since,
                              },
                            }),
                          refresh,
                        )
                      }
                    >
                      {r.since ? "Pause" : "Turn on replies"}
                    </Button>
                  )}
                </div>
                <div className="grid gap-4 sm:grid-cols-[1fr_2fr]">
                  <div className="min-w-0">
                    <h3 className={muted}>Comment includes</h3>
                    <p className="break-words font-medium">{r.keywords}</p>
                  </div>
                  <div className="min-w-0">
                    <h3 className={muted}>Private message</h3>
                    <p className="whitespace-pre-wrap break-words text-sm">{r.message}</p>
                  </div>
                </div>
                <p className="border-t pt-3 text-xs text-muted-foreground">
                  {r.sent} sent · {r.failed} unconfirmed or failed{r.lastSent && " · Last sent " + when(r.lastSent)}
                  {r.checked && " · Last checked " + when(r.checked)}
                </p>
                <Alert error={r.error ?? r.lastError ?? undefined} />
              </article>
            );
          })}
        </>
      )}
      <details className="text-sm">
        <summary className="cursor-pointer font-medium">Which comments get a reply?</summary>
        <p className={"mt-2 max-w-2xl " + muted}>
          Only new comments after activation count. A rule for one post takes priority over rules for the latest 25 posts. If
          several rules of the same kind match, the oldest one sends the message. Pausing stops future replies.
        </p>
      </details>
    </section>
  );
}

function Conversation({ comment, reply }: { comment: string; reply?: string }) {
  return (
    <div className="space-y-3 text-sm">
      <div className="space-y-1">
        <p className="text-xs text-muted-foreground">Public comment</p>
        <p className="w-fit max-w-[90%] break-words rounded-2xl rounded-tl-sm border bg-background px-4 py-2">{comment}</p>
      </div>
      {reply && (
        <div className="space-y-1">
          <p className="text-right text-xs text-muted-foreground">Your private message</p>
          <p className="ml-auto w-fit max-w-[90%] whitespace-pre-wrap break-words rounded-2xl rounded-tr-sm bg-violet-600 px-4 py-2 text-white">
            {reply}
          </p>
        </div>
      )}
    </div>
  );
}

function RuleEditor({
  account,
  name,
  existing,
  exampleMode,
  close,
  refresh,
}: {
  account: string;
  name: string;
  existing?: ReplyRule;
  exampleMode: boolean;
  close: () => void;
  refresh: () => void;
}) {
  const [post, setPost] = useState(existing?.post ?? "");
  const [specific, setSpecific] = useState(!!post);
  const [search, setSearch] = useState("");
  const [keywords, setKeywords] = useState(existing?.keywords ?? (exampleMode ? "guide" : ""));
  const [message, setMessage] = useState(existing?.message ?? (exampleMode ? example : ""));
  const [sample, setSample] = useState<string>();
  const posts = useReport<RecentPost[]>(specific ? "/posts?account=" + encodeURIComponent(account) : null);
  const save = useAction();
  const selected = posts.data?.find((p) => p.id === post);
  const options = posts.data?.filter((p) => p.title.toLowerCase().includes(search.trim().toLowerCase()));
  const valid = matchesComment(keywords, keywords);
  const comment =
    sample ??
    keywords
      .split(",")
      .find((k) => matchesComment(k, k))
      ?.trim() ??
    "";
  const match = matchesComment(keywords, comment);
  const scope = specific ? post : "";
  return (
    <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,3fr)_minmax(20rem,2fr)]">
      <fieldset disabled={save.busy} className={panel + " !space-y-5"}>
        <div>
          <h2 className="font-semibold">
            {existing ? "Edit rule" : "New rule"} · {name}
          </h2>
          <p className={muted}>
            {existing?.since
              ? "The original rule is active. Saving your changes pauses it."
              : "Save first, then turn on replies when you’re ready."}
          </p>
        </div>
        <div className="space-y-2">
          <h3 className="text-sm font-medium">1. Where should we watch for comments?</h3>
          <div className="flex flex-wrap gap-2">
            <Button variant={!specific ? "secondary" : "outline"} aria-pressed={!specific} onClick={() => setSpecific(false)}>
              Latest 25 posts
            </Button>
            <Button variant={specific ? "secondary" : "outline"} aria-pressed={specific} onClick={() => setSpecific(true)}>
              One post
            </Button>
          </div>
          {specific ? (
            <>
              {post ? (
                <div className="flex items-center gap-2 rounded-lg border p-3 text-sm">
                  <p className="min-w-0 flex-1 break-words">{selected?.title ?? "Post " + post}</p>
                  {selected?.url && (
                    <a target="_blank" rel="noreferrer" className="underline" href={selected.url}>
                      View
                    </a>
                  )}
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setPost("");
                      setSearch("");
                    }}
                  >
                    Change
                  </Button>
                </div>
              ) : (
                <>
                  <input
                    className={input}
                    type="search"
                    aria-label="Search recent posts"
                    placeholder="Search recent posts"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                  {posts.busy && <p className={muted}>Loading posts…</p>}
                  {options &&
                    (options.length ? (
                      <div className="max-h-48 divide-y overflow-auto rounded-lg border">
                        {options.map((p) => (
                          <button
                            key={p.id}
                            onClick={() => setPost(p.id)}
                            className="block w-full break-words p-3 text-left text-sm hover:bg-muted"
                          >
                            {p.title}
                          </button>
                        ))}
                      </div>
                    ) : (
                      <p className={muted}>{posts.data?.length ? "No posts match this search." : "No recent posts available."}</p>
                    ))}
                </>
              )}
              <Alert error={posts.error} />
              {posts.error && (
                <Button variant="outline" onClick={posts.refresh}>
                  Retry
                </Button>
              )}
            </>
          ) : (
            <p className={muted}>New posts join automatically. Older posts drop out as you publish.</p>
          )}
        </div>
        <label className="block space-y-2 text-sm font-medium">
          <span>2. Comment includes any of these words or phrases</span>
          <input className={input} value={keywords} placeholder="guide, send it" onChange={(e) => setKeywords(e.target.value)} />
          <span className={"block font-normal " + muted}>
            Separate phrases with commas. “Guide” matches “GUIDE please!” and skips “guidelines”.
          </span>
        </label>
        <label className="block space-y-2 text-sm font-medium">
          <span>3. Send this private message</span>
          <textarea
            rows={4}
            className={input}
            value={message}
            placeholder="Write your reply and include any link here"
            onChange={(e) => setMessage(e.target.value)}
          />
        </label>
      </fieldset>
      <aside className={panel + " lg:sticky lg:top-4 lg:row-span-2"}>
        <h2 className="font-semibold">Test your reply</h2>
        <p className={muted}>This checks the keywords for this rule only. No message is sent.</p>
        <label className="block space-y-2 text-sm font-medium">
          <span>Sample comment</span>
          <input className={input} placeholder="Try a comment" value={comment} onChange={(e) => setSample(e.target.value)} />
        </label>
        <div className="space-y-4 rounded-xl bg-muted/60 p-4">
          <p role="status" className={"text-sm font-medium " + (match ? live : "")}>
            {!valid
              ? "Add a keyword to test."
              : !comment
                ? "Type a comment to test."
                : !match
                  ? "No match · no reply"
                  : message.trim()
                    ? "Keyword matched"
                    : "Keyword matched · add a message"}
          </p>
          {comment && <Conversation comment={comment} reply={match ? message.trim() : undefined} />}
        </div>
      </aside>
      <fieldset disabled={save.busy} className="min-w-0 space-y-2">
        <Alert error={save.error} />
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={close}>
            Discard
          </Button>
          <Button
            disabled={!valid || !message.trim() || (specific && !post)}
            onClick={() =>
              void save.run(
                () =>
                  social("/rules", {
                    rule: { account, keywords, message, post: scope, enabled: false },
                    id: existing?.id,
                    revision: existing?.revision,
                  }),
                () => {
                  close();
                  refresh();
                },
              )
            }
          >
            {save.busy ? "Saving…" : existing?.since ? "Save and pause" : "Save paused"}
          </Button>
        </div>
      </fieldset>
    </div>
  );
}
