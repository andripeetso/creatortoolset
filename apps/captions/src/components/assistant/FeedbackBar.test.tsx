// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantMessage } from "@contracts/assistant";
import { useChatMode } from "@/lib/chat-mode";
import { useFeedback } from "@/lib/review-feedback";

const { confirmDialogMock } = vi.hoisted(() => ({ confirmDialogMock: vi.fn(async () => true) }));
vi.mock("@/lib/dialogs", () => ({ confirmDialog: confirmDialogMock }));

import { FeedbackBar, chatFeedbackVideos, shortenTitles } from "./FeedbackBar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLDivElement | undefined;

/** Where the app is, for a pill that opens its video. */
function Where() {
  const at = useLocation();
  return <output hidden>{at.pathname + at.search}</output>;
}

const renderBar = (messages?: AssistantMessage[]) => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(<MemoryRouter><FeedbackBar messages={messages} /><Where /></MemoryRouter>));
  return host;
};

afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  useFeedback.setState({ count: null, current: null, on: false, slot: null, rev: 0, added: null });
  useChatMode.setState({ on: false, page: true, bare: false });
  confirmDialogMock.mockReset().mockResolvedValue(true);
  vi.unstubAllGlobals();
});

const msgWithCuts: AssistantMessage[] = [
  {
    id: "m1",
    role: "assistant",
    text: "Draft 2 ready",
    at: 1000,
    media: [
      { id: "review:a1:2", kind: "video", title: "Campaign – Video 2 · Draft 2 · Version A", src: "/p1", href: "/review/a1?v=2", cut: { asset: "a1", n: 2, comments: 2, openComments: 2 } },
      { id: "review:a2:2", kind: "video", title: "Campaign – Video 2 · Draft 2 · Version B", src: "/p2", href: "/review/a2?v=2", cut: { asset: "a2", n: 2, comments: 1, openComments: 1 } },
      { id: "review:a3:2", kind: "video", title: "Campaign – Video 2 · Draft 2 · Version C", src: "/p3", href: "/review/a3?v=2", cut: { asset: "a3", n: 2 } },
    ],
  },
];

describe("FeedbackBar multi-video feedback strip", () => {
  it("shortens shared prefixes across multi-video titles", () => {
    expect(shortenTitles(["Campaign – Video 2 · Draft 2 · Version A", "Campaign – Video 2 · Draft 2 · Version B"])).toEqual([
      "Version A",
      "Version B",
    ]);
    expect(shortenTitles(["Only one video"])).toEqual(["Only one video"]);
  });

  it("shows all feedbacked and active chat videos above the composer even after returning to chat, skipping replaced drafts", () => {
    const withReplaced: AssistantMessage[] = [
      {
        id: "m0",
        role: "assistant",
        text: "Draft 1",
        at: 500,
        media: [
          { id: "review:a1:1", kind: "video", title: "Campaign – Video 2 · Draft 1 · Version A", src: "/p0", href: "/review/a1?v=1", cut: { asset: "a1", n: 1, state: "replaced", comments: 2, openComments: 2 } },
        ],
      },
      ...msgWithCuts,
    ];
    const videos = chatFeedbackVideos(withReplaced, null);
    expect(videos.map((v) => [v.shortTitle, v.openComments])).toEqual([
      ["Version A", 2],
      ["Version B", 1],
      ["Version C", 0],
    ]);

    const el = renderBar(withReplaced);
    expect(el.textContent).toContain("3 open across 2 videos");
    // one plain line until it is unrolled
    expect(el.textContent).toContain("Video feedback");
    expect(el.querySelectorAll('[role="listitem"]').length).toBe(0);
    act(() => el.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    const pills = [...el.querySelectorAll('[role="listitem"]')].map((b) => b.textContent);
    expect(pills).toEqual(["Version A2", "Version B1", "Version C"]);
  });

  it("opens the current video's feedback list by default in feedback mode, seeks live, and lets the user untoggle it", async () => {
    const focus = vi.fn();
    useFeedback.setState({
      count: 1,
      on: true,
      current: {
        asset: "a1",
        n: 2,
        title: "Campaign – Video 2 · Draft 2 · Version A",
        href: "/review/a1?v=2",
        comments: [{ id: "c1", version: 2, t: 14, text: "Cut tighter here", author: "ana", createdAt: 1000, mine: false }],
        focus,
        patch: vi.fn(),
      },
    });

    const el = renderBar(msgWithCuts);
    // Short header label keeps Back to chat safe at narrow chat widths
    expect(el.textContent).toContain("Feedback mode");
    expect(el.textContent).toContain("Back to chat");
    // Drawer is visible immediately in feedback mode without an extra click
    expect(el.textContent).toContain("0:14");
    expect(el.textContent).toContain("Cut tighter here");

    const jumpBtn = [...el.querySelectorAll("button")].find((b) => b.textContent?.includes("0:14"))!;
    await act(async () => jumpBtn.click());
    expect(focus).toHaveBeenCalledWith(expect.objectContaining({ id: "c1", t: 14 }));

    // Clicking the active pill untoggles / collapses the list
    const firstPill = el.querySelectorAll<HTMLButtonElement>('[role="listitem"]')[0]!;
    await act(async () => firstPill.click());
    expect(el.textContent).not.toContain("Cut tighter here");
  });

  it("in feedback mode lights only the video on the right, and another video's pill opens that video there", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    useChatMode.setState({ on: true, page: false, bare: false });
    useFeedback.setState({
      count: 0,
      on: true,
      current: { asset: "a1", n: 2, title: "Campaign – Video 2 · Draft 2 · Version A", href: "/review/a1?v=2", comments: [], focus: vi.fn(), patch: vi.fn() },
    });
    const el = renderBar(msgWithCuts);
    const pills = [...el.querySelectorAll<HTMLButtonElement>('[role="listitem"]')];
    expect(pills.map((p) => p.getAttribute("aria-current"))).toEqual(["true", null, null]);

    await act(async () => pills[1]!.click());
    // no second selection beside the video being commented on: Version B opens on the right, and the page shows
    expect(el.querySelector("output")!.textContent).toBe("/review/a2?v=2");
    expect(useChatMode.getState().page).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(el.textContent).not.toContain("Loading feedback");
  });

  it("re-opens and animates a newly added comment even if the list was collapsed, and folds back on Back to chat", async () => {
    const base = {
      asset: "a1",
      n: 2,
      title: "Campaign – Video 2 · Draft 2 · Version A",
      href: "/review/a1?v=2",
      focus: vi.fn(),
      patch: vi.fn(),
    };
    useFeedback.setState({
      count: 1,
      on: true,
      current: {
        ...base,
        comments: [{ id: "c1", version: 2, t: 14, text: "First note", author: "ana", createdAt: 1000, mine: false }],
      },
    });

    const el = renderBar(msgWithCuts);
    // Collapse via the Hide button
    const hideBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Hide feedback list"]')!;
    await act(async () => hideBtn.click());
    expect(el.textContent).not.toContain("First note");

    // Simulate posting a new comment from the comment box
    act(() => {
      useFeedback.setState({
        count: 2,
        current: {
          ...base,
          comments: [
            { id: "c1", version: 2, t: 14, text: "First note", author: "ana", createdAt: 1000, mine: false },
            { id: "c2", version: 2, t: 22, text: "Fresh feedback", author: "ana", createdAt: 2000, mine: false },
          ],
        },
        added: { asset: "a1", n: 2, id: "c2", at: 2000 },
      });
    });

    expect(el.textContent).toContain("Fresh feedback");
    expect(el.textContent).toContain("Added");
    expect(el.querySelector("li.ct-feedback-land")).not.toBeNull();
    expect(el.querySelector(".ct-feedback-pop")?.textContent).toBe("2");

    // Switching back to chat folds the drawer and the video pills away, behind the one line
    act(() => {
      useFeedback.setState({ on: false, added: null });
    });
    expect(el.textContent).not.toContain("Fresh feedback");
    expect(el.textContent).toContain("Video feedback");
    expect(el.querySelectorAll('[role="listitem"]').length).toBe(0);
    act(() => el.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    expect(el.querySelectorAll('[role="listitem"]').length).toBe(3);
  });

  it("clears previous video comments on switch, reveals hidden chat pane on jump, and confirms before delete", async () => {
    let resolveB!: (r: Response) => void;
    let a1Comments = [{ id: "c1", version: 2, t: 10, text: "Note on A", author: "ana", createdAt: 1000, mine: false }];
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url.includes("/api/review/assets/a1?quiet")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              asset: { id: "a1", name: "A", versions: [{ n: 2 }] },
              comments: a1Comments,
            }),
          ),
        );
      }
      if (url.includes("/api/review/assets/a2?quiet")) {
        return new Promise<Response>((r) => {
          resolveB = r;
        });
      }
      if (init?.method === "PATCH") return Promise.resolve(new Response(JSON.stringify({ id: "c1", resolved: true })));
      if (init?.method === "DELETE") {
        a1Comments = [];
        return Promise.resolve(new Response(JSON.stringify({ ok: true })));
      }
      return Promise.resolve(new Response(JSON.stringify({})));
    });
    vi.stubGlobal("fetch", fetchMock);
    useChatMode.setState({ on: true, page: false, bare: false });

    const el = renderBar(msgWithCuts);
    act(() => el.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    const pills = el.querySelectorAll<HTMLButtonElement>('[role="listitem"]');

    // Open Video A and verify its comment loads
    await act(async () => {
      pills[0]!.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(el.textContent).toContain("Note on A");

    // Clicking a comment timestamp reveals the hidden right-hand page
    const jumpBtn = [...el.querySelectorAll("button")].find((b) => b.textContent?.includes("0:10"))!;
    await act(async () => jumpBtn.click());
    expect(useChatMode.getState().page).toBe(true);

    // Resolving sends PATCH
    const resolveBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Resolve comment"]')!;
    await act(async () => resolveBtn.click());
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/review/assets/a1/comments/c1",
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ resolved: true }) }),
    );

    // Canceling confirmDialog prevents DELETE
    confirmDialogMock.mockResolvedValueOnce(false);
    const deleteBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Delete comment"]')!;
    await act(async () => deleteBtn.click());
    expect(fetchMock).not.toHaveBeenCalledWith("/api/review/assets/a1/comments/c1", expect.objectContaining({ method: "DELETE" }));

    // Confirming delete sends DELETE and removes row
    confirmDialogMock.mockResolvedValueOnce(true);
    await act(async () => deleteBtn.click());
    expect(fetchMock).toHaveBeenCalledWith("/api/review/assets/a1/comments/c1", expect.objectContaining({ method: "DELETE" }));
    expect(el.textContent).not.toContain("Note on A");

    // Put a comment back on A, reload A, then switch to B while B is still loading: A's comment must not linger under B
    a1Comments = [{ id: "c1b", version: 2, t: 12, text: "Second note on A", author: "ana", createdAt: 1500, mine: false }];
    await act(async () => pills[0]!.click());
    await act(async () => {
      pills[0]!.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(el.textContent).toContain("Second note on A");

    await act(async () => pills[1]!.click());
    expect(el.textContent).not.toContain("Second note on A");
    expect(el.textContent).toContain("Loading feedback");

    await act(async () => {
      resolveB(
        new Response(
          JSON.stringify({
            asset: { id: "a2", name: "B", versions: [{ n: 2 }] },
            comments: [{ id: "c2", version: 2, t: 30, text: "Note on B", author: "ana", createdAt: 2000, mine: false }],
          }),
        ),
      );
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(el.textContent).toContain("Note on B");
  });
});
