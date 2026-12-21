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

const local = { id: "parakeet-tdt-0.6b-v3", name: "Parakeet v3", size: "494 MB", here: true, removable: true, progress: null };
const server = "https://tiny-acrobatics.example/api/transcribe";

it("distinguishes the speech server's model from the downloaded backup", () => {
  const other = { ...local, id: "parakeet-tdt-0.6b-v2", name: "Parakeet v2" };
  const { row, host } = mount({ server, serverAnswers: true, serverModel: other.id, model: local.id, models: [local, other] });
  expect(row("dictation-server")!.textContent).toContain("Parakeet v2");
  expect(row("dictation-model")!.textContent).toContain("Backup model on this Mac");
  expect(row("dictation-model")!.textContent).not.toContain("In use");
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="Use Parakeet v2 as backup"]')!.click());
  expect(posted).toEqual([`thismac-dictation:model:${other.id}`]);
});

it("keeps a downloaded model labeled as backup even when an older app cannot name the speech server's model", () => {
  const { row } = mount({ server, model: local.id, models: [local] });
  expect(row("dictation-model")!.textContent).toContain("Backup");
  expect(row("dictation-model")!.textContent).not.toContain("In use");
  expect(row("dictation-server")!.textContent).not.toContain(local.name);
});

it("shows the selected Mac model in use when no speech server is set", () => {
  const { row } = mount({ server: "", model: local.id, models: [local] });
  expect(row("dictation-model")!.textContent).toContain("In use");
});

it("drops a stale server model when dictation has to run on this Mac", () => {
  const { row } = mount({ server, serverAnswers: false, serverModel: "old model", model: local.id, models: [local] });
  expect(row("dictation-server")!.textContent).toContain("Offline · transcribed on this Mac");
  expect(row("dictation-server")!.textContent).not.toContain("old model");
});

it("shows the actual last source separately and ignores a healthy check while the server is paused", () => {
  const { host, row } = mount({
    server, serverAnswers: true, serverModel: "old model", serverPaused: true,
    lastDictation: "This Mac · Parakeet v3", model: local.id, models: [local],
  });
  expect(row("dictation-server")!.textContent).toContain("Temporarily paused · using Parakeet v3 on this Mac");
  expect(host.textContent).not.toContain("old model");
  expect(host.textContent).toContain("Last dictation");
  expect(host.textContent).toContain("This Mac · Parakeet v3");
});

it("keeps the last result visible when the server is paused without a downloaded backup", () => {
  const { host, row } = mount({ server, serverPaused: true, lastDictation: "Speech server · Parakeet v3" });
  expect(row("dictation-server")!.textContent).toContain("Temporarily paused · recordings kept in History");
  expect(host.textContent).toContain("Speech server · Parakeet v3");
});
