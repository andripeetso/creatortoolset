// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it } from "vitest";
import type { AssistantMessage, CutState } from "@contracts/assistant";
import { ChatVideos } from "./ChatVideos";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const card = (asset: string, n: number, state?: CutState, openComments = 0): AssistantMessage => ({
  id: `m-${asset}-${n}`,
  role: "assistant",
  text: "",
  at: n,
  status: "done",
  media: [{ id: `review:${asset}:${n}`, kind: "video", title: `Tiny Acrobatics · ${asset} · Draft ${n}`, src: "", href: `/review/${asset}?v=${n}`, cut: { asset, n, ...(state ? { state } : {}), comments: openComments, openComments } }],
});

let root: Root | undefined;
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = undefined;
  document.body.innerHTML = "";
});
const show = (messages: AssistantMessage[]) => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root!.render(<MemoryRouter><ChatVideos messages={messages} /></MemoryRouter>));
  return document.body.querySelector("button");
};

it("counts the chat's videos by their newest draft, leaving out the rejected one and the drafts that were replaced", () => {
  const button = show([card("ep1", 1, "replaced"), card("ep1", 2, "approved"), card("ep2", 1, undefined, 3), card("ep3", 1, "rejected")]);
  expect(button?.textContent).toBe("2");
  expect(button?.getAttribute("aria-label")).toBe("This chat's 2 videos");
});

it("says nothing for a chat with one video: its own card is enough", () => {
  expect(show([card("ep1", 1)])).toBeNull();
});

