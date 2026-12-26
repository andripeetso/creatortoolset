import { lazy, Suspense, useMemo, useState } from "react";
import { useSearchParams } from "react-router";
import { ListVideo, RotateCcw } from "lucide-react";
import type { AssetCard } from "@contracts/library";
import { useWorkspace } from "@/lib/workspace";
import { useMe } from "@/lib/auth";
import { confirmDialog } from "@/lib/dialogs";
import { Button } from "@/components/ui/button";
import type { FinalsTile } from "../FinalsPage";
import type { Review } from "./review";
import type { Start } from "./BatchReview";

const BatchReview = lazy(() => import("./BatchReview"));

function read(key: string): Review | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "null") as Review | null;
    if (Array.isArray(saved?.entries) && saved.entries.length && saved.entries.every((e) => e?.drafts?.[e.cut]?.destinations instanceof Array))
      return saved;
  } catch {
    /* No saved review. */
  }
}

export function ReviewLauncher({ library, shown, cards }: { library: string; shown: FinalsTile[]; cards: AssetCard[] }) {
  const user = useMe()?.username;
  const workspace = useWorkspace((w) => w.currentProjectId);
  const scope = "ct:finals:review:v1:" + JSON.stringify([user, workspace, library]);
  const ids = useMemo(() => {
    const videos = new Set(cards.filter((c) => c.kind === "video").map((c) => c.versionId));
    return shown
      .filter((t) => t.kind !== "carousel" && (t.kind === "reel" || t.piece.items.some((i) => i.versionId && videos.has(i.versionId))))
      .map((t) => t.piece.id);
  }, [shown, cards]);
  return <Launch key={scope} scope={scope} ids={ids} cards={cards} />;
}

function Launch({ scope, ids, cards }: { scope: string; ids: string[]; cards: AssetCard[] }) {
  const [params, setParams] = useSearchParams();
  const prepared = params.get("review");
  const [start, setStart] = useState<Start>();
  const [saved, setSaved] = useState(() => read(scope));
  const [asking, setAsking] = useState(false);
  const [recent, setRecent] = useState(() => {
    try {
      return localStorage.getItem(scope + ":prepared");
    } catch {
      return null;
    }
  });

  const storageKey = prepared ? scope + ":" + prepared : scope;
  const linked = useMemo(() => (prepared ? { ids: [], prepared, saved: read(storageKey) } : undefined), [prepared, storageKey]);
  const previous = saved?.entries.map((e) => e.id) ?? [];
  async function begin() {
    if (saved) {
      setAsking(true);
      const ok = await confirmDialog({
        title: "Start a new review?",
        body: "This replaces the saved review on this computer, including its notes. Submitted posts stay in the social calendar.",
        ok: "Start new review",
      });
      setAsking(false);
      if (!ok) return;
    }
    try {
      localStorage.removeItem(scope + ":playhead");
    } catch {
      /* No saved playhead. */
    }
    setStart({ ids });
  }
  function close() {
    if (prepared) {
      const found = read(storageKey);
      if (found) {
        setRecent(prepared);
        try {
          localStorage.setItem(scope + ":prepared", prepared);
        } catch {
          /* The original link still works. */
        }
      }
      const next = new URLSearchParams(params);
      next.delete("review");
      setParams(next, { replace: true });
    }
    setStart(undefined);
    setSaved(read(scope));
  }
  const batch = linked ?? start;
  return (
    <>
      {recent && !prepared && (
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            const next = new URLSearchParams(params);
            next.set("review", recent);
            setParams(next);
          }}
        >
          <RotateCcw />
          Resume chat review
        </Button>
      )}
      {saved && (
        <Button size="sm" variant="outline" onClick={() => setStart({ ids: previous, saved })}>
          <RotateCcw />
          Resume review ({previous.length})
        </Button>
      )}
      {!!ids.length && (
        <Button size="sm" variant={saved ? "ghost" : "outline"} onClick={() => void begin()} disabled={asking}>
          <ListVideo />
          {saved ? "New review" : "Review videos"} ({ids.length})
        </Button>
      )}
      {batch && (
        <Suspense fallback={<span className="text-xs">Opening review…</span>}>
          <BatchReview key={storageKey} start={batch} cards={cards} storageKey={storageKey} close={close} />
        </Suspense>
      )}
    </>
  );
}
