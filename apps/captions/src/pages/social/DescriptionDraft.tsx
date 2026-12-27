import { useEffect, useRef, useState } from "react";
import { PenLine } from "lucide-react";
import type { SocialVideo } from "@contracts/social";
import { Button } from "@/components/ui/button";
import { Alert, input, social } from "./shared";

type Props = { video: SocialVideo; account: string; caption: string; apply: (caption: string) => void };
export function DescriptionDraft({ video, account, caption, apply }: Props) {
  const [brief, setBrief] = useState("");
  const [expanded, expand] = useState(false);
  const active = useRef<AbortController | undefined>(undefined);
  const [request, start] = useState<AbortController>();
  const [suggestion, show] = useState("");
  const [error, fail] = useState("");
  useEffect(() => {
    start(undefined);
    show("");
    fail("");
    return () => active.current?.abort();
  }, [video.versionId, video.itemId, account, caption]);
  async function generate() {
    const controller = new AbortController();
    active.current = controller;
    start(controller);
    fail("");
    show("");
    try {
      const result = await social<{ caption: string }>(
        "/draft",
        { itemId: video.itemId, versionId: video.versionId, account, caption, brief },
        controller.signal,
      );
      if (!controller.signal.aborted) show(result.caption);
    } catch (e) {
      if (!controller.signal.aborted) fail(e instanceof Error ? e.message : "Could not draft a description.");
    } finally {
      if (!controller.signal.aborted) start(undefined);
    }
  }
  if (!expanded)
    return (
      <Button size="sm" variant="ghost" onClick={() => expand(true)}>
        <PenLine />
        Draft with AI
      </Button>
    );
  return (
    <div className="space-y-2 rounded-lg bg-violet-500/5 p-3">
      <input
        className={input}
        aria-label="Writing direction"
        placeholder="Optional direction, e.g. open with a question"
        disabled={!!request}
        value={brief}
        onChange={(e) => {
          setBrief(e.target.value);
          show("");
        }}
      />
      {suggestion && <p className="whitespace-pre-wrap break-words text-sm">{suggestion}</p>}
      <Alert error={error} />
      <div className="flex flex-wrap gap-2">
        {suggestion && (
          <Button
            size="sm"
            onClick={() => {
              apply(suggestion);
              expand(false);
            }}
          >
            Use draft
          </Button>
        )}
        <Button size="sm" variant="outline" disabled={!!request} onClick={generate}>
          <PenLine />
          {request ? "Drafting…" : suggestion ? "Retry" : "Generate"}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            request?.abort();
            start(undefined);
            show("");
            fail("");
            expand(false);
          }}
        >
          Dismiss
        </Button>
      </div>
    </div>
  );
}
