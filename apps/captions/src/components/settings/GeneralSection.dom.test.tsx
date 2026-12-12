// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_WORK_PREFS, type WorkPrefs } from "@contracts/work-prefs";
import { useWorkPrefs } from "@/lib/setup";
import { AssistantSection, GeneralSection } from "./GeneralSection";

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let serverPrefs: WorkPrefs;
const putBodies: Array<Partial<WorkPrefs>> = [];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  serverPrefs = { ...DEFAULT_WORK_PREFS };
  putBodies.length = 0;
  useWorkPrefs.setState({ prefs: { ...serverPrefs } });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/work-prefs" && init?.method === "PUT") {
        const patch = JSON.parse(String(init.body ?? "{}")) as Partial<WorkPrefs>;
        putBodies.push(patch);
        serverPrefs = { ...serverPrefs, ...patch };
        return new Response(JSON.stringify(serverPrefs), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url === "/api/work-prefs") {
        return new Response(JSON.stringify(serverPrefs), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } });
    }),
  );

  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  if (root) {
    await act(async () => root!.unmount());
    root = null;
  }
  host?.remove();
  host = null;
  useWorkPrefs.setState({ prefs: null });
  vi.unstubAllGlobals();
});

it("edits usage limits under Assistant and keeps editing preferences under General on Mac", async () => {
  document.documentElement.dataset.macThisMac = "1";
  try {
    await act(async () => root!.render(<MemoryRouter><GeneralSection /></MemoryRouter>));
    expect(host!.querySelector('[data-settings-row="always-materialize"]')).toBeTruthy();
    expect(host!.querySelector('[data-settings-row="mac-permissions"]')).toBeNull();

    await act(async () => root!.render(<MemoryRouter><AssistantSection /></MemoryRouter>));
    expect(host!.querySelector('[data-settings-row="mac-permissions"]')).toBeTruthy();
    expect(host!.querySelector('[data-settings-row="always-materialize"]')).toBeNull();
    const toggle = host!.querySelector<HTMLButtonElement>('[aria-label="Snooze chats"]')!;
    const enabled = toggle.getAttribute("aria-checked") !== "true";
    await act(async () => toggle.click());
    expect(putBodies).toEqual([{ snoozeLimited: enabled }]);
    expect(toggle.getAttribute("aria-checked")).toBe(String(enabled));
  } finally {
    delete document.documentElement.dataset.macThisMac;
  }
});

describe("GeneralSection timelineMode toggle", () => {
  it("flips timelineMode between symbolic_first and always_materialize", async () => {
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <GeneralSection />
        </MemoryRouter>,
      );
    });

    const row = host!.querySelector('[data-settings-row="always-materialize"]');
    expect(row).toBeTruthy();
    expect(row!.textContent).toContain("Always build editable timeline");

    const toggle = row!.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Always build editable timeline"]');
    expect(toggle).toBeTruthy();
    expect(toggle!.getAttribute("aria-checked")).toBe("false");

    // Turn on -> always_materialize
    await act(async () => {
      toggle!.click();
    });
    expect(putBodies).toEqual([{ timelineMode: "always_materialize" }]);
    expect(useWorkPrefs.getState().prefs?.timelineMode).toBe("always_materialize");
    expect(toggle!.getAttribute("aria-checked")).toBe("true");

    // Turn off -> symbolic_first
    await act(async () => {
      toggle!.click();
    });
    expect(putBodies).toEqual([{ timelineMode: "always_materialize" }, { timelineMode: "symbolic_first" }]);
    expect(useWorkPrefs.getState().prefs?.timelineMode).toBe("symbolic_first");
    expect(toggle!.getAttribute("aria-checked")).toBe("false");
  });
});
