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

import { commentsOf, turnOf } from "./AssistantDock";
import { FeedbackBar, chatFeedbackVideos, shortenTitles } from "./FeedbackBar";
import { VideoCards } from "./VideoCard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLDivElement | undefined;

/** Where the app is, for a pill that opens its video. */
function Where() {
  const at = useLocation();
  return <output hidden>{at.pathname + at.search}</output>;
}

const renderBar = (messages?: AssistantMessage[], notes?: { fresh: string[]; told: string[] }) => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(<MemoryRouter><FeedbackBar messages={messages} notes={notes} /><Where /></MemoryRouter>));
  return host;
};

afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  useFeedback.setState({ count: null, current: null, on: false, slot: null, rev: 0, added: null, withComments: true, resend: false });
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
    // a video a reply only showed is not this chat's to take comments for, unless the chat made it too
    const shown = (asset: string): AssistantMessage => ({ id: `s-${asset}`, role: "assistant", text: "", at: 400, media: [{ id: `review:${asset}:1`, kind: "video", title: "Shown", src: "/s", href: `/review/${asset}?v=1`, cut: { asset, n: 1, shown: true, comments: 1, openComments: 1 } }] });
    expect(chatFeedbackVideos([shown("elsewhere")], null)).toEqual([]);
    expect(chatFeedbackVideos([shown("elsewhere"), ...withReplaced], null)).toHaveLength(chatFeedbackVideos(withReplaced, null).length);
    const videos = chatFeedbackVideos(withReplaced, null);
    expect(videos.map((v) => [v.shortTitle, v.openComments])).toEqual([
      ["Version A", 2],
      ["Version B", 1],
      ["Version C", 0],
    ]);

    // nothing over the message box while no Review video stands beside the chat
    expect(renderBar(withReplaced).textContent).toBe("/");
    act(() => root!.unmount());
    host!.remove();
    useFeedback.setState({ count: 0 });
    const el = renderBar(withReplaced);
    expect(el.textContent).toContain("3 open");
    expect(el.querySelector('[title*="across 2 videos"]')).not.toBeNull();
    // one plain line until it is unrolled; closed, the box is the chat's and the line offers the comment box
    const press = (label: string) => act(() => [...el.querySelectorAll("button")].find((b) => b.textContent === label)!.click());
    expect(el.textContent).not.toContain("Commenting on");
    // open = the box writes comments on the video, and says so; Back to chat closes it
    press("Comment on video");
    expect(useFeedback.getState().on).toBe(true);
    expect(el.textContent).toContain("Commenting on");
    press("Back to chat");
    expect(useFeedback.getState().on).toBe(false);
    expect(el.textContent).not.toContain("Commenting on");
    expect(el.querySelector('button[aria-label="Switch video"]')).toBeNull();
    act(() => el.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    // unrolling shows one dropdown instead of a stack of pills
    const trigger = el.querySelector<HTMLButtonElement>('button[aria-label="Switch video"]')!;
    expect(trigger.textContent).toContain("Version A");
    act(() => trigger.click());
    const options = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].map((b) => b.textContent);
    expect(options).toEqual(["Version A2", "Version B1", "Version CNeeds review"]);
  });

  it("offers to send the new comments with a chat message, once, and the sent ones again only on purpose", () => {
    // no Review video open: the chat's own open comments still go to the AI, so the tick shows (and nothing about where it sends)
    const el = renderBar(msgWithCuts, { fresh: ["c1", "c2"], told: ["c3"] });
    expect(el.textContent).not.toContain("Comment on video");
    const tick = () => el.querySelector<HTMLButtonElement>('label button[role="checkbox"]')!;
    // only the ones no message took yet: a comment goes to the AI once
    expect(tick().parentElement!.textContent).toBe("Send with 2 new comments");
    expect(tick().getAttribute("aria-checked")).toBe("true");
    expect(turnOf({ text: "hi" })).toEqual({ text: "hi" });
    act(() => tick().click());
    expect(tick().getAttribute("aria-checked")).toBe("false");
    expect(useFeedback.getState().withComments).toBe(false);
    // what the box queues while it is off (AssistantDock send) is posted as comments: false
    expect(turnOf({ text: "hi", comments: false })).toEqual({ text: "hi", comments: false });

    // nothing new: the sent ones go again only on purpose (off until ticked)
    act(() => root!.render(<MemoryRouter><FeedbackBar messages={msgWithCuts} notes={{ fresh: [], told: ["c1", "c2", "c3"] }} /><Where /></MemoryRouter>));
    expect(tick().parentElement!.textContent).toBe("Send 3 comments again");
    expect(tick().getAttribute("aria-checked")).toBe("false");
    act(() => tick().click());
    expect(useFeedback.getState().resend).toBe(true);
    expect(turnOf({ text: "hi", comments: "all" })).toEqual({ text: "hi", comments: "all" });
    // the ticks as a message takes them: the again tick only while it is the one showing; the untick whatever the page knows
    const some = { fresh: ["c1"], told: ["c2"] };
    const none = { fresh: [], told: ["c1", "c2"] };
    expect(commentsOf(none, { withComments: true, resend: true })).toEqual({ comments: "all" });
    expect(commentsOf(some, { withComments: true, resend: true })).toEqual({});
    expect(commentsOf(some, { withComments: false, resend: false })).toEqual({ comments: false });
    expect(commentsOf(undefined, { withComments: false, resend: false })).toEqual({ comments: false });
    expect(commentsOf(none, { withComments: true, resend: false })).toEqual({});
    // none open at all, no video open: no line
    act(() => root!.render(<MemoryRouter><FeedbackBar messages={msgWithCuts} /><Where /></MemoryRouter>));
    expect(el.textContent).toBe("/");
  });

  it("skips rejected drafts unless open on the right, and preserves draft numbers on fallback current videos", () => {
    const withRejected: AssistantMessage[] = [
      {
        id: "m1",
        role: "assistant",
        text: "Drafts",
        at: 1000,
        media: [
          { id: "review:a1:4", kind: "video", title: "Campaign – Video 1 · Draft 4", src: "/p1", href: "/review/a1?v=4", cut: { asset: "a1", n: 4, state: "rejected" } },
          { id: "review:a2:5", kind: "video", title: "Campaign – Video 2 · Draft 5 · Version A", src: "/p2", href: "/review/a2?v=5", cut: { asset: "a2", n: 5, state: "rejected", comments: 1, openComments: 1 } },
          { id: "review:a3:5", kind: "video", title: "Campaign – Video 2 · Draft 5 · Version B", src: "/p3", href: "/review/a3?v=5", cut: { asset: "a3", n: 5 } },
        ],
      },
    ];
    // a1 and a2 are rejected and not current -> omitted, comments or not; current a1:3 not in messages -> keeps Draft 3
    const videos = chatFeedbackVideos(withRejected, {
      asset: "a1",
      n: 3,
      title: "Campaign – Video 1",
      href: "/review/a1?v=3",
      comments: [],
      focus: vi.fn(),
      patch: vi.fn(),
    });
    expect(videos.map((v) => v.shortTitle)).toEqual(["Video 2 · Draft 5 · Version B", "Video 1 · Draft 3"]);
  });

  it("opens the current video's feedback list by default in feedback mode, seeks live, and lets the user hide and re-show it", async () => {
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
    // Header uses a compact video selector dropdown instead of stacked pills
    expect(el.textContent).toContain("Commenting on");
    expect(el.textContent).toContain("Back to chat");
    expect(el.querySelector('button[aria-label="Switch video"]')?.textContent).toContain("Version A");
    // Compact drawer header does not repeat the full video title under the dropdown
    expect(el.textContent).not.toContain("Campaign – Video 2 · Draft 2 · Version A");
    // Drawer is visible immediately in feedback mode without an extra click
    expect(el.textContent).toContain("0:14");
    expect(el.textContent).toContain("Cut tighter here");

    const jumpBtn = [...el.querySelectorAll("button")].find((b) => b.textContent?.includes("0:14"))!;
    await act(async () => jumpBtn.click());
    expect(focus).toHaveBeenCalledWith(expect.objectContaining({ id: "c1", t: 14 }));

    // Clicking Hide collapses the list to a quiet one-line re-open button
    const hideBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Hide feedback list"]')!;
    await act(async () => hideBtn.click());
    expect(el.textContent).not.toContain("Cut tighter here");
    expect(el.textContent).toContain("Show 1 open comment");
    const showBtn = [...el.querySelectorAll("button")].find((b) => b.textContent?.includes("Show 1 open comment"))!;
    await act(async () => showBtn.click());
    expect(el.textContent).toContain("Cut tighter here");
  });

  it("in feedback mode stays sleek with 0 comments and switches the Review video from the header dropdown", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    useChatMode.setState({ on: true, page: false, bare: false });
    useFeedback.setState({
      count: 0,
      on: true,
      current: { asset: "a1", n: 2, title: "Campaign – Video 2 · Draft 2 · Version A", href: "/review/a1?v=2", comments: [], focus: vi.fn(), patch: vi.fn() },
    });
    const el = renderBar(msgWithCuts);
    // No empty drawer and no stacked pills when current video has 0 comments
    expect(el.textContent).not.toContain("No comments on this video yet.");
    expect(el.querySelectorAll('[role="listitem"]').length).toBe(0);

    const trigger = el.querySelector<HTMLButtonElement>('button[aria-label="Switch video"]')!;
    await act(async () => trigger.click());
    const options = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')];
    expect(options.map((o) => o.getAttribute("aria-selected"))).toEqual(["true", "false", "false"]);

    await act(async () => options[1]!.click());
    // Picking Version B opens it on the right and reveals the Review page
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
    expect(el.querySelector(".ct-feedback-pop")?.textContent).toContain("2 open");

    // Switching back to chat folds the drawer behind the one neutral line
    act(() => {
      useFeedback.setState({ on: false, added: null });
    });
    expect(el.textContent).not.toContain("Fresh feedback");
    expect(el.textContent).toContain("Comment on video");
    expect(el.textContent).not.toContain("Back to chat");
    expect(el.querySelector('button[aria-label="Switch video"]')).toBeNull();
    act(() => el.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    expect(el.querySelector('button[aria-label="Switch video"]')).not.toBeNull();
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

    useFeedback.setState({ count: 0 }); // a Review video beside the chat (not one of these)
    const el = renderBar(msgWithCuts);
    // Unrolling immediately loads the default video (Version A) in 1 click
    await act(async () => {
      el.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click();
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

    // Put a comment back on A, collapse & re-open, then switch to B via dropdown while B is still loading: A's comment must not linger under B
    a1Comments = [{ id: "c1b", version: 2, t: 12, text: "Second note on A", author: "ana", createdAt: 1500, mine: false }];
    await act(async () => el.querySelector<HTMLButtonElement>('button[aria-label="Hide feedback list"]')!.click());
    await act(async () => {
      el.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(el.textContent).toContain("Second note on A");

    const trigger = el.querySelector<HTMLButtonElement>('button[aria-label="Switch video"]')!;
    await act(async () => trigger.click());
    const options = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')];
    await act(async () => options[1]!.click());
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

  it("lets the user edit their own comments inline (button or double-click) with Enter to save and Escape to cancel", async () => {
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/review/assets/a1/comments/c1" && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as { text?: string };
        return Promise.resolve(new Response(JSON.stringify({ id: "c1", text: body.text, editedAt: 5000 })));
      }
      return Promise.resolve(new Response(JSON.stringify({})));
    });
    vi.stubGlobal("fetch", fetchMock);

    let live: NonNullable<ReturnType<typeof useFeedback.getState>["current"]>["comments"] = [
      { id: "c1", version: 2, t: 11, text: "Original typo", author: "me", createdAt: 1000, mine: true },
      { id: "c2", version: 2, t: 20, text: "Someone else", author: "ana", createdAt: 2000, mine: false },
    ];
    const syncCurrent = () => {
      useFeedback.setState({
        count: live.length,
        on: true,
        current: {
          asset: "a1",
          n: 2,
          title: "Campaign – Video 2 · Draft 2 · Version A",
          href: "/review/a1?v=2",
          comments: live,
          focus: vi.fn(),
          patch: (fn) => {
            live = fn(live);
            syncCurrent();
          },
        },
      });
    };
    syncCurrent();

    const el = renderBar(msgWithCuts);
    // Only own comments get an Edit button
    const editBtns = el.querySelectorAll<HTMLButtonElement>('button[aria-label="Edit comment"]');
    expect(editBtns.length).toBe(1);

    // Click Edit -> opens inline textarea; Escape cancels without PATCH
    await act(async () => editBtns[0]!.click());
    const box1 = el.querySelector<HTMLTextAreaElement>('textarea[aria-label="Edit comment text"]')!;
    expect(box1).not.toBeNull();
    expect(box1.value).toBe("Original typo");
    await act(async () => {
      box1.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(el.querySelector('textarea[aria-label="Edit comment text"]')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    // Double-click comment text -> opens inline textarea; edit + Enter saves via PATCH and blurs focus
    const textBtn = [...el.querySelectorAll("button")].find((b) => b.textContent?.includes("Original typo"))!;
    await act(async () => {
      textBtn.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    const box2 = el.querySelector<HTMLTextAreaElement>('textarea[aria-label="Edit comment text"]')!;
    expect(box2).not.toBeNull();
    box2.focus();
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(box2, "Fixed wording");
      box2.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      box2.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await new Promise((r) => setTimeout(r, 10));
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/review/assets/a1/comments/c1",
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ text: "Fixed wording" }) }),
    );
    expect(el.querySelector('textarea[aria-label="Edit comment text"]')).toBeNull();
    expect(el.textContent).toContain("Fixed wording");
    expect(el.textContent).toContain("(edited)");
    expect(document.activeElement?.tagName).not.toBe("TEXTAREA");
  });

  it("scrolls to the picked video's card in the chat when selected from the video dropdown", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify({ asset: { id: "a2", name: "B", versions: [{ n: 2 }] }, comments: [] })))));
    useFeedback.setState({
      count: 0,
      on: true,
      current: { asset: "a1", n: 2, title: "Campaign – Video 2 · Draft 2 · Version A", href: "/review/a1?v=2", comments: [], focus: vi.fn(), patch: vi.fn() },
    });

    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() =>
      root!.render(
        <MemoryRouter>
          <VideoCards media={msgWithCuts[0]!.media} />
          <FeedbackBar messages={msgWithCuts} />
          <Where />
        </MemoryRouter>,
      ),
    );

    const targetCard = host.querySelector<HTMLLIElement>('li[data-feedback-cut="a2:2"]')!;
    expect(targetCard).not.toBeNull();
    const scrollIntoView = vi.fn();
    targetCard.scrollIntoView = scrollIntoView;

    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Switch video"]')!;
    await act(async () => trigger.click());
    const options = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')];
    await act(async () => {
      options[1]!.click();
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "center" });
    expect(host.querySelector("output")!.textContent).toBe("/review/a2?v=2");

    // Once the switched video finishes loading into Review, scroll runs again after the new drawer settles
    await act(async () => {
      useFeedback.setState({
        count: 1,
        current: {
          asset: "a2",
          n: 2,
          title: "Campaign – Video 2 · Draft 2 · Version B",
          href: "/review/a2?v=2",
          comments: [{ id: "c2", version: 2, t: 5, text: "Swap clip", author: "me", createdAt: 1000, mine: true }],
          focus: vi.fn(),
          patch: vi.fn(),
        },
      });
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
  });

  it("keeps the edit draft open with an error when PATCH fails, then saves on a fetched non-current video", async () => {
    let failNext = true;
    let stored = [{ id: "c1", version: 2, t: 9, text: "Old note", author: "me", createdAt: 1000, mine: true }];
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url.includes("/api/review/assets/a1?quiet")) {
        return Promise.resolve(new Response(JSON.stringify({ asset: { id: "a1", name: "A", versions: [{ n: 2 }] }, comments: stored })));
      }
      if (url === "/api/review/assets/a1/comments/c1" && init?.method === "PATCH") {
        if (failNext) {
          failNext = false;
          return Promise.resolve(new Response(JSON.stringify({ error: "Save failed" }), { status: 500 }));
        }
        const body = JSON.parse(String(init.body)) as { text?: string };
        stored = [{ ...stored[0]!, text: body.text!, editedAt: 9000 } as (typeof stored)[number] & { editedAt: number }];
        return Promise.resolve(new Response(JSON.stringify(stored[0])));
      }
      return Promise.resolve(new Response(JSON.stringify({})));
    });
    vi.stubGlobal("fetch", fetchMock);

    useFeedback.setState({ count: 0 });
    const el = renderBar(msgWithCuts);
    await act(async () => {
      el.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(el.textContent).toContain("Old note");

    await act(async () => el.querySelector<HTMLButtonElement>('button[aria-label="Edit comment"]')!.click());
    const box = el.querySelector<HTMLTextAreaElement>('textarea[aria-label="Edit comment text"]')!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(box, "Updated on fetched list");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // First save fails: editor stays open with the user's typed draft and displays the error
    const saveBtn = [...el.querySelectorAll("button")].find((b) => b.textContent === "Save")!;
    await act(async () => {
      saveBtn.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(el.textContent).toContain("Save failed");
    const keptBox = el.querySelector<HTMLTextAreaElement>('textarea[aria-label="Edit comment text"]')!;
    expect(keptBox).not.toBeNull();
    expect(keptBox.value).toBe("Updated on fetched list");

    // Second save succeeds: closes editor and shows updated text + (edited)
    await act(async () => {
      saveBtn.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(el.querySelector('textarea[aria-label="Edit comment text"]')).toBeNull();
    expect(el.textContent).toContain("Updated on fetched list");
    expect(el.textContent).toContain("(edited)");
  });
});
