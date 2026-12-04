// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { MAX_REFS, type AssistantRef } from "@contracts/assistant";
import { CLIP_CARDS, LIBRARY_REFS, MAX_CLIPS, readClips, readRefs, withClips, withRefs, type DraggedClip } from "@/lib/chat-clips";
import { turnOf } from "./AssistantDock";
import { Composer } from "./Composer";
import { EMPTY_DRAFT, draftEmpty, type Draft } from "./draft";

// Clips dragged from the Media Library into the chat: a chip each in the box, removable, a clip twice is once, and the
// message carries their version ids (what the tools take) with nothing to upload.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cartwheel: DraggedClip = { id: "ast_1", versionId: "v_1", title: "Tiny Acrobatics cartwheel", thumbUrl: "/api/library/media/v_1/thumb" };
const handstand: DraggedClip = { id: "ast_2", versionId: "v_2", title: "Tiny Acrobatics handstand" };
const winterFolder: AssistantRef = { kind: "libraryFolder", id: "col_winter", subId: "lib_1", title: "WinterPromo", detail: "Media Library" };
const arollFolder: AssistantRef = { kind: "libraryFolder", id: "col_aroll", subId: "lib_1", title: "A-roll", detail: "Smart folder" };
const drop = (data: Record<string, string>) => ({ getData: (t: string) => data[t] ?? "" });

let root: Root | undefined;
let host: HTMLDivElement | undefined;
afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
});

it("a drop of the library's clips reads each one; anything else is none", () => {
  expect(readClips(drop({ [CLIP_CARDS]: JSON.stringify([cartwheel, handstand, { id: "x" }]) }))).toEqual([cartwheel, handstand]);
  expect(readClips(drop({ [CLIP_CARDS]: "not json" }))).toEqual([]);
  expect(readClips(drop({ "text/plain": "hello" }))).toEqual([]);
});

it("a drop of library folders reads valid refs, deduplicates by kind+id+subId, and enforces MAX_REFS", () => {
  expect(readRefs(drop({ [LIBRARY_REFS]: JSON.stringify([winterFolder, arollFolder, { kind: "bogus", id: "x" }]) }))).toEqual([winterFolder, arollFolder]);
  expect(readRefs(drop({ [LIBRARY_REFS]: "not json" }))).toEqual([]);
  expect(withRefs([winterFolder], [winterFolder, arollFolder, arollFolder])).toEqual([winterFolder, arollFolder]);
  const many = Array.from({ length: MAX_REFS + 5 }, (_, i) => ({ kind: "workshop" as const, id: `ses_${i}`, title: `Project ${i}` }));
  expect(withRefs([], many)).toHaveLength(MAX_REFS);
  expect(draftEmpty({ ...EMPTY_DRAFT, refs: [winterFolder] })).toBe(false);
});

it("a clip already in the box, or twice in one drop, is added once; never more than the limit", () => {
  expect(withClips([cartwheel], [cartwheel, handstand, handstand])).toEqual([cartwheel, handstand]);
  const many = Array.from({ length: MAX_CLIPS + 5 }, (_, i) => ({ id: `a${i}`, versionId: `v${i}`, title: `Clip ${i}` }));
  expect(withClips([], many)).toHaveLength(MAX_CLIPS);
  expect(draftEmpty({ ...EMPTY_DRAFT, clips: [cartwheel] })).toBe(false);
});

it("each clip is a chip with its picture and name; its × takes that one out", () => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const noop = () => {};
  function Box() {
    const [draft, setDraft] = useState<Draft>({ ...EMPTY_DRAFT, clips: [cartwheel, handstand] });
    return <Composer draft={draft} setDraft={setDraft} onSend={noop} onStop={noop} onFiles={noop} onPaste={() => false} quote={null} onDropQuote={noop} waiting={false} />;
  }
  act(() => root!.render(<Box />));
  expect(host.textContent).toContain("Tiny Acrobatics cartwheel");
  expect(host.textContent).toContain("Tiny Acrobatics handstand");
  expect(host.querySelector<HTMLImageElement>('img[src="/api/library/media/v_1/thumb"]')).not.toBeNull();
  act(() => host!.querySelector<HTMLButtonElement>('button[aria-label="Remove Tiny Acrobatics cartwheel"]')!.click());
  expect(host.textContent).not.toContain("Tiny Acrobatics cartwheel");
  expect(host.textContent).toContain("Tiny Acrobatics handstand");
});

it("the message carries the clips as version ids and tagged refs as kind/id pairs", () => {
  expect(turnOf({ text: "Use these", clips: [cartwheel, handstand] })).toEqual({ text: "Use these", clips: ["v_1", "v_2"] });
  expect(turnOf({ text: "Use folder", refs: [winterFolder] })).toEqual({
    text: "Use folder",
    refs: [{ kind: "libraryFolder", id: "col_winter", subId: "lib_1" }],
  });
  expect(turnOf({ text: "Hi" })).toEqual({ text: "Hi" });
});
