// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DocumentEditor, shortVersionLabels, TextArea } from "./DocumentEditor";
import type { WorkshopDocument } from "@/lib/workshop";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("a drag-select that ends outside the field still gets the Cite pill; a triple-click doesn't", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const picked = vi.fn();
  await act(async () => root.render(<TextArea value="like a supported plank" disabled={false} onChange={() => {}} onSelectRange={picked} />));
  const el = host.querySelector("textarea")!;
  el.focus();
  el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  el.setSelectionRange(7, 22);
  document.body.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 100, clientY: 200, detail: 1 }));
  expect(picked).toHaveBeenLastCalledWith(7, 22, { x: 106, y: 210 });

  picked.mockClear();
  el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  document.body.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 100, clientY: 200, detail: 3 }));
  expect(picked).toHaveBeenLastCalledWith(7, 22, undefined);
  act(() => root.unmount());
});

it("shortVersionLabels drops shared piece prefixes, respects word boundaries, and handles mixed or unlabeled items", () => {
  expect(
    shortVersionLabels([
      { key: "a", label: "YouAreOneOfMyPeople · v1" },
      { key: "b", label: "YouAreOneOfMyPeople · v2" },
      { key: "c", label: "YouAreOneOfMyPeople · v3" },
    ]),
  ).toEqual({ a: "v1", b: "v2", c: "v3" });

  expect(
    shortVersionLabels([
      { key: "a", label: "YouAreOneOfMyPeople · YouAreOneOfMyPeople_hook1" },
      { key: "b", label: "YouAreOneOfMyPeople · YouAreOneOfMyPeople - short" },
    ]),
  ).toEqual({ a: "hook1", b: "short" });

  expect(
    shortVersionLabels([
      { key: "a", label: "Run · Running" },
      { key: "b", label: "Run · Run_fast" },
    ]),
  ).toEqual({ a: "Running", b: "fast" });

  expect(
    shortVersionLabels([
      { key: "a", label: "YouAreOneOfMyPeople · v1" },
      { key: "b", label: "YouAreOneOfMyPeople" },
      { key: "c", label: "YouAreOneOfMyPeople · v3" },
    ]),
  ).toEqual({ a: "v1", b: "Version 2", c: "v3" });

  expect(
    shortVersionLabels([
      { key: "a", label: "YouAreOneOfMyPeople" },
      { key: "b", label: "YouAreOneOfMyPeople" },
      { key: "c", label: "YouAreOneOfMyPeople" },
    ]),
  ).toEqual({ a: "Version 1", b: "Version 2", c: "Version 3" });

  expect(
    shortVersionLabels([
      { key: "a", label: "Cut A · v1" },
      { key: "b", label: "Cut B · v1" },
    ]),
  ).toEqual({ a: "Cut A · v1", b: "Cut B · v1" });

  // a piece name holding " · " still leaves only the version names
  expect(
    shortVersionLabels([
      { key: "a", label: "Reel · Risk vs. Danger · V1A" },
      { key: "b", label: "Reel · Risk vs. Danger · V1B" },
    ]),
  ).toEqual({ a: "V1A", b: "V1B" });

  // a version name holding " · " keeps it; only the shared lead goes
  expect(
    shortVersionLabels([
      { key: "a", label: "Launch · Reel · v1" },
      { key: "b", label: "Launch · Reel · Hook · B" },
    ]),
  ).toEqual({ a: "v1", b: "Hook · B" });

  // one version keeps its own name; a file name repeating a shared part drops it
  expect(shortVersionLabels([{ key: "a", label: "Session · Talk · Session_hook1" }])).toEqual({ a: "hook1" });
});

it("switching Finals version tabs keeps the tablist mounted and flushes unsaved text to the previous version", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const saved = vi.fn();
  const doc = {
    id: "d1",
    sessionId: "s1",
    kind: "reel",
    title: "Reel script",
    blocks: [{ id: "b1", text: "Opening line", author: "user" }],
    frameworkIds: [],
    versions: [],
    createdAt: 1,
    updatedAt: 1,
  } as unknown as WorkshopDocument;
  const finalsVersions = [
    { key: "v1", label: "YouAreOneOfMyPeople · cut1" },
    { key: "v2", label: "YouAreOneOfMyPeople · cut2" },
  ];

  await act(async () =>
    root.render(
      <DocumentEditor doc={doc} locked={false} saving={false} onChange={() => {}} finalsVersions={finalsVersions} onVersionCaption={saved} />,
    ),
  );

  const tablist = host.querySelector('[role="tablist"]')!;
  const tabs = () => Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
  expect(tabs().map((t) => t.textContent)).toEqual(["Main", "cut1", "cut2"]);

  // focus and click cut1; tablist DOM node and button focus must survive the switch
  tabs()[1]!.focus();
  await act(async () => tabs()[1]!.click());
  expect(host.querySelector('[role="tablist"]')).toBe(tablist);
  expect(document.activeElement).toBe(tabs()[1]);

  // type into cut1's caption box and immediately switch to cut2 before the 700ms debounce fires
  const captionArea = host.querySelector<HTMLTextAreaElement>('textarea[placeholder="This version\'s post description"]')!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    setValue.call(captionArea, "Custom caption for cut1");
    captionArea.dispatchEvent(new Event("input", { bubbles: true }));
  });

  tabs()[2]!.focus();
  await act(async () => tabs()[2]!.click());
  expect(saved).toHaveBeenCalledTimes(1);
  expect(saved).toHaveBeenCalledWith("v1", "Custom caption for cut1");
  expect(host.querySelector('[role="tablist"]')).toBe(tablist);
  expect(document.activeElement).toBe(tabs()[2]);

  act(() => root.unmount());
});
