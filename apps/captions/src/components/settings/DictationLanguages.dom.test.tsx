// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { Dictation } from "./DictationSettings";
import type { DictationState, ThisMacState } from "./ThisMacSection";

// Settings → Dictation: the languages dictation listens for, and each key's service as its own choice of Engine.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const posted: string[] = [];
let unmount = () => {};
afterEach(() => {
  act(() => unmount());
  document.body.innerHTML = "";
  posted.length = 0;
  delete (window as unknown as { webkit?: unknown }).webkit;
});

function mount(over: Partial<DictationState>) {
  (window as unknown as { webkit: unknown }).webkit = { messageHandlers: { window: { postMessage: vi.fn((m: string) => posted.push(m)) } } };
  const dictation = {
    on: true, keys: { talk: "F13", history: "", file: "", cancel: "" }, picking: null, engine: "mac", server: "",
    model: "whisper-large-v3-turbo", models: [], keep: 10, sounds: true, needs: null, ...over,
  } as DictationState;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  act(() => root.render(<Dictation mac={{ dictation } as ThisMacState} />));
  unmount = () => root.unmount();
  const row = (id: string) => host.querySelector(`[data-settings-row="${id}"]`);
  return { host, row };
}

it("lists the languages dictation listens for, and tells the Mac the ones left when one is removed", () => {
  const { host, row } = mount({ languages: ["en", "et"], service: "" });
  expect(row("dictation-languages")).not.toBeNull();
  const remove = [...host.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "Remove Estonian")!;
  act(() => remove.click());
  expect(posted).toEqual(["thismac-dictation:languages:en"]);
});

it("shows the key's service picked for the server's engine", () => {
  const { row } = mount({ languages: ["et"], engine: "server", service: "openai/whisper-1" });
  expect(row("dictation-engine")!.textContent).toContain("OpenAI (your key)");
});

it("an older Mac app, which keeps neither, gets no languages row and the one server choice", () => {
  const { row } = mount({ engine: "server" });
  expect(row("dictation-languages")).toBeNull();
  expect(row("dictation-engine")!.textContent).toContain("Deepgram or OpenAI (your key)");
});
