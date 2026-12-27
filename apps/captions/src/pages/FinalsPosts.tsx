import { useEffect, useState, type ReactNode } from "react";
import { CalendarDays, CircleCheck, Link2, Send, X, type LucideIcon } from "lucide-react";
import type { Piece, PieceItem, PostHint } from "@contracts/library";
import { PLATFORMS } from "@contracts/connectors";
import { Button } from "@/components/ui/button";
import { PublishRow } from "./FinalsPublish";
import { addPosting, addPostingUndoable, linkedOnInstagram, platformOfLink, postHints, removePosting } from "@/lib/library";

const platformLabel = (id: string) => PLATFORMS.find((p) => p.id === id)?.label ?? id;

/** One row of the post panel: icon, title, its state, its actions; what it opens goes under it. Posts and the
 *  Content Workshop share it, so the two read alike. */
export function Card({ icon: Icon, title, status, actions, children }: { icon: LucideIcon; title: string; status: string; actions?: ReactNode; children?: ReactNode }) {
  return (
    <section aria-label={title} className="rounded-lg border border-zinc-500/25">
      <div className="flex flex-wrap items-center gap-3 px-3 py-2.5">
        <Icon className="h-4 w-4 shrink-0 text-zinc-500" />
        <span className="min-w-0 flex-1">
          <span className="block text-sm">{title}</span>
          <span className="block truncate text-xs text-zinc-500">{status}</span>
        </span>
        {actions}
      </div>
      {children && <div className="flex flex-col gap-2 border-t border-zinc-500/15 px-3 py-2.5">{children}</div>}
    </section>
  );
}

/** A post link: pasted, its platform picked from the address (changeable for a short link). */
export function PostingForm({ onAdd, onCancel }: { onAdd: (input: { platform: string; url?: string }) => void; onCancel: () => void }) {
  const [platform, setPlatform] = useState<string>(PLATFORMS[0].id);
  const [url, setUrl] = useState("");
  return (
    <form
      className="flex flex-wrap gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        onAdd({ platform, url: url.trim() || undefined });
      }}
    >
      <input
        aria-label="Post link"
        placeholder="Paste the post's link"
        autoFocus
        type="url"
        value={url}
        onChange={(e) => {
          setUrl(e.target.value);
          const found = platformOfLink(e.target.value);
          if (found) setPlatform(found);
        }}
        className="min-w-0 flex-1 basis-48 rounded-md border border-zinc-500/30 bg-transparent px-2 py-1 text-sm outline-none focus:border-violet-500"
      />
      <select
        aria-label="Platform"
        value={platform}
        onChange={(e) => setPlatform(e.target.value)}
        className="rounded-md border border-zinc-500/30 bg-transparent px-2 py-1 text-sm"
      >
        {PLATFORMS.map((p) => (
          <option key={p.id} value={p.id}>
            {p.label}
          </option>
        ))}
      </select>
      <Button type="submit" size="sm" variant="outline">
        Add
      </Button>
      <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
        Cancel
      </Button>
    </form>
  );
}

/** The last suggestions of each version, so going back to one shows them at once. */
const lastHints = new Map<string, PostHint[]>();

/** The account's own posts this piece most likely became, one click to link. Shows nothing when there are none to offer. */
export function PostHints({ libraryId, pieceId, text, disabled, onLink }: { libraryId: string; pieceId: string; text: string; disabled: boolean; onLink: (url: string) => void }) {
  const key = `${libraryId}/${pieceId}/${text}`;
  const [, redraw] = useState(0);
  useEffect(() => {
    let live = true;
    void postHints(libraryId, pieceId, text).then(
      (posts) => {
        lastHints.set(key, posts);
        if (live) redraw((n) => n + 1);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [libraryId, pieceId, text, key]);
  const hints = lastHints.get(key) ?? [];
  if (!hints.length) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs text-zinc-500">Your latest posts on Instagram</span>
      {hints.map((h) => (
        <div key={h.shortcode} className="flex items-center gap-2 text-sm">
          {h.thumbnailUrl ? <img src={h.thumbnailUrl} alt="" className="h-10 w-8 shrink-0 rounded object-cover" /> : <span className="h-10 w-8 shrink-0 rounded bg-zinc-500/15" />}
          <a href={h.url} target="_blank" rel="noreferrer" className="min-w-0 flex-1 hover:underline">
            <span className="block truncate">{h.caption || h.url.replace(/^https?:\/\/(www\.)?/, "")}</span>
            <span className="block text-xs text-zinc-500">
              {new Date(h.takenAt).toLocaleDateString()}
              {h.match && <span className="text-violet-500"> · Matches the description</span>}
            </span>
          </a>
          <Button size="sm" variant={h.match ? "default" : "outline"} disabled={disabled} onClick={() => onLink(h.url)}>
            <Link2 className="h-4 w-4" /> Link
          </Button>
        </div>
      ))}
    </div>
  );
}

/**
 * Where a finished piece was posted: each posting with its link, Mark as posted, a pasted link, and (until it has its
 * Instagram link) the account's own posts to link with one click.
 */
export function PostsCard({
  libraryId,
  piece,
  item,
  items,
  text,
  locked,
  readOnly,
  video = false,
  change,
  onPiece,
  onError,
}: {
  libraryId: string;
  piece: Piece;
  /** Where a new posting goes. */
  item: PieceItem;
  /** Whose postings show: the one version, or every slide of a carousel (it is one post). */
  items: PieceItem[];
  /** The post description: the suggested posts are matched against it. */
  text: string;
  /** Nothing can be pressed right now: a change is running, or the viewer may not change the piece. */
  locked: boolean;
  /** The viewer may not change the piece: no posts are offered. */
  readOnly: boolean;
  /** `item` is a video that can go out as a Reel. */
  video?: boolean;
  /** Runs one change to the piece the way the editor runs its others. */
  change: (call: () => Promise<Piece>) => void;
  onPiece: (next: Piece) => void;
  onError: (e: unknown) => void;
}) {
  const [adding, setAdding] = useState(false); // the post link form is open
  const posts = items.flatMap((i) => i.postings.map((p) => ({ ...p, itemId: i.id })));
  const posted = piece.items.some((i) => i.postings.length > 0);
  // offered while a change runs too (its buttons wait): hiding it then would read the posts again after every change
  const hinting = !readOnly && !linkedOnInstagram(items);
  const add = (input: { platform: string; url?: string }) => change(() => addPosting(libraryId, piece.id, item.id, input));
  return (
    <Card
      icon={Send}
      title="Posts"
      status={posts.length ? `Posted on ${[...new Set(posts.map((p) => platformLabel(p.platform)))].join(", ")}` : "No saved posts"}
      actions={
        !adding && (
          <>
            {!posted && (
              <Button
                size="sm"
                variant="outline"
                disabled={locked}
                onClick={() => change(() => addPostingUndoable(libraryId, piece.id, item, { platform: PLATFORMS[0].id }, "marked as posted", onPiece, onError))}
              >
                <CircleCheck className="h-4 w-4" /> Mark as posted
              </Button>
            )}
            <Button size="sm" variant="outline" disabled={locked} onClick={() => setAdding(true)}>
              <Link2 className="h-4 w-4" /> Add link
            </Button>
          </>
        )
      }
    >
      {(posts.length > 0 || adding || hinting || (video && !readOnly)) && (
        <>
          {video && item.versionId && !readOnly && (
            <div className="space-y-2">
              {!locked && <Button size="sm" variant="outline" asChild>
                <a href={"/finals/social/calendar?item=" + encodeURIComponent(item.id) + "&version=" + encodeURIComponent(item.versionId)}><CalendarDays /> Schedule</a>
              </Button>}
              <PublishRow key={item.versionId} libraryId={libraryId} pieceId={piece.id} itemId={item.id} versionId={item.versionId} text={text} disabled={locked} />
            </div>
          )}
          {posts.map((p) => (
            <div key={p.id} className="flex items-center gap-2 text-sm">
              <span className="shrink-0">{platformLabel(p.platform)}</span>
              {p.url ? (
                <a href={p.url} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate text-zinc-400 hover:text-zinc-200 hover:underline">
                  {p.url.replace(/^https?:\/\/(www\.)?/, "")}
                </a>
              ) : (
                <span className="flex-1 text-zinc-500">No link yet</span>
              )}
              <span className="shrink-0 text-xs text-zinc-500">{new Date(p.postedAt).toLocaleDateString()}</span>
              <button
                type="button"
                aria-label={`Remove posting on ${platformLabel(p.platform)}`}
                disabled={locked}
                onClick={() => change(() => removePosting(libraryId, piece.id, p.itemId, p.id))}
                className="shrink-0 rounded p-1 text-zinc-500 hover:text-zinc-200"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
          {adding && (
            <PostingForm
              onCancel={() => setAdding(false)}
              onAdd={(input) => {
                setAdding(false);
                add(input);
              }}
            />
          )}
          {hinting && <PostHints libraryId={libraryId} pieceId={piece.id} text={text} disabled={locked} onLink={(url) => add({ platform: "instagram", url })} />}
        </>
      )}
    </Card>
  );
}
