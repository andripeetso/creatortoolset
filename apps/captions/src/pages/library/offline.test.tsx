// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssetCard } from "@contracts/library";
import { listAssets } from "@/lib/library";
import { AssetRow, AssetTile } from "./ClipCards";
import { anyFilter } from "./Filters";

// The Mac app's own computer in the Media Library: the mark on a card, the Location filter.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const card: AssetCard = { id: "a1", libraryId: "lib", kind: "video", title: "Beach run", versionId: "v1", versionN: 1, tags: [], aiTags: [], state: "ready" };

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  document.documentElement.dataset.macDevice = "dev_mac";
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  delete document.documentElement.dataset.macDevice;
  vi.unstubAllGlobals();
});
const show = (el: React.ReactNode) => act(() => root.render(el));
const mark = () => host.querySelector('[aria-label="On this computer"]');

describe("the mark on a card", () => {
  it("shows on a clip on this computer, in the grid and in the list, and nowhere else", () => {
    show(<AssetTile asset={{ ...card, here: true }} onOpen={() => {}} />);
    expect(mark()?.getAttribute("title")).toBe("On this computer");
    show(<AssetRow asset={{ ...card, here: true }} onOpen={() => {}} />);
    expect(mark()).not.toBeNull();
    show(<AssetTile asset={card} onOpen={() => {}} />);
    expect(mark()).toBeNull();
  });
});

describe("Location: This computer", () => {
  it("sends the location with the person's kept clips; a browser has no computer of its own, so it sends no location", async () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    expect(anyFilter({ location: "server" })).toBe(true);
    expect(anyFilter({})).toBe(false);
    void listAssets("lib_1", { location: "here", versions: ["v1"] });
    const url = String(vi.mocked(fetch).mock.calls.at(-1)?.[0]);
    expect(url).toContain("location=here");
    expect(url).toContain("versions=v1");
    delete document.documentElement.dataset.macDevice;
    void listAssets("lib_1", { location: "here" });
    expect(String(vi.mocked(fetch).mock.calls.at(-1)?.[0])).not.toContain("location=");
  });
});
