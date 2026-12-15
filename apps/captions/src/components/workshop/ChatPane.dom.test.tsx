// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import type { WorkshopDocument } from "@/lib/workshop";
import { ChatPane } from "./ChatPane";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("checks an interrupted steer against the original reply after reload, without sending a fresh turn", async () => {
  const div = document.createElement("div");
  const root = createRoot(div);
  const onSend = vi.fn(async () => true);
  const noop = vi.fn();
  localStorage.setItem("draft:queue", JSON.stringify([{ id: "one", steering: "original", text: "Add a slide", pasted: [], images: [] }]));
  const post = vi.fn(async () => { throw new Error("Disconnected"); });
  vi.stubGlobal("fetch", post);
  try {
    await act(async () => root.render(<MemoryRouter>
      <ChatPane draftKey="draft" messages={[]} sessionId="project" thinking={false} aiAvailable onSend={onSend}
        activeDoc={{ id: "piece", blocks: [] } as unknown as WorkshopDocument} docs={[]} sources={[]} loaded={[]} pinned={[]}
        deep={false} researchAvailable={false} selectedIds={[]} full onResetLoaded={noop} onUnpin={noop}
        onAddHit={noop} onReadHit={noop} onStop={noop} onDeep={noop} onRevert={noop} onRetry={noop}
        onOpenDoc={noop} onOpenAudit={noop} onProposal={noop} />
    </MemoryRouter>));
    expect(post).toHaveBeenCalledWith("/api/workshop/sessions/project/chat/original/steer", expect.objectContaining({
      body: JSON.stringify({ text: "Add a slide", queueId: "one" }),
    }));
    expect(div.textContent).toContain("Unconfirmed");
    expect(onSend).not.toHaveBeenCalled();
    vi.stubGlobal("fetch", async () => Response.json({ accepted: true }));
    await act(async () => div.querySelector<HTMLButtonElement>('button[title="Check delivery"]')!.click());
    expect(localStorage.getItem("draft:queue")).toBeNull();
    expect(onSend).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});
