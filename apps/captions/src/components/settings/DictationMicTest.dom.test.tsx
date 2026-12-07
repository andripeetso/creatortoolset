// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { Dictation } from "./DictationSettings";
import type { DictationState, ThisMacState } from "./ThisMacSection";

// Settings → Dictation → Microphone: always-live level meter, unplug fallback, default-mic switch, error/pause recovery, visibility pause, and unmount stop.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const posted: string[] = [];
const mounts: Array<{ unmount: () => void; host: HTMLDivElement }> = [];

afterEach(() => {
  for (const m of mounts.splice(0)) {
    act(() => m.unmount());
    m.host.remove();
  }
  posted.length = 0;
  delete (window as unknown as { webkit?: unknown }).webkit;
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
});

const macState = (over: Partial<DictationState> = {}): ThisMacState =>
  ({
    answer: "",
    aiOn: true,
    running: 0,
    lastError: null,
    notice: null,
    paired: true,
    problem: null,
    servers: [],
    dictation: {
      on: true,
      keys: { talk: "Hold fn", history: "", file: "", cancel: "F16" },
      picking: null,
      model: "whisper-large-v3-turbo",
      models: [{ id: "whisper-large-v3-turbo", name: "Whisper Large v3 Turbo", size: "1.6 GB", here: true, removable: false, progress: null }],
      keep: 10,
      sounds: true,
      mic: "ssl",
      mics: [{ id: "ssl", name: "SSL 2+" }, { id: "builtin", name: "MacBook Pro Microphone" }],
      test: true,
      needs: null,
      ...over,
    },
  }) as ThisMacState;

const mount = (over: Partial<DictationState> = {}) => {
  (window as unknown as { webkit: { messageHandlers: { window: { postMessage: (m: string) => void } } } }).webkit = {
    messageHandlers: { window: { postMessage: vi.fn((m: string) => posted.push(m)) } },
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = (next: Partial<DictationState> = over) => act(() => root.render(<Dictation mac={macState(next)} />));
  render(over);
  mounts.push({ unmount: () => root.unmount(), host });
  const row = () => host.querySelector('[data-settings-row="dictation-mic"]')!;
  const meter = () => row().querySelector('[role="meter"]');
  const actionButton = () => [...row().querySelectorAll("button")].find((b) => b.textContent === "Retry" || b.textContent === "Resume");
  return { host, row, meter, actionButton, render, unmount: () => act(() => root.unmount()) };
};

const emitLevel = (detail: { level: number | null; name: string | null; error?: string | null }) =>
  act(() => {
    window.dispatchEvent(new CustomEvent("mac-mic-level", { detail }));
  });

const setVisible = (visible: boolean) => {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: visible ? "visible" : "hidden" });
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
};

it("starts live on mount without a Test button, updates the meter, restarts on unplug without double-stop, and stops on unmount", () => {
  const s = mount();
  expect(s.host.querySelector('[data-settings-row="dictation-mic-test"]')).toBeNull();
  expect(posted).toEqual(["thismac-dictation:test:1"]);
  expect(s.meter()?.getAttribute("aria-valuenow")).toBe("0");

  emitLevel({ level: 0.5, name: "SSL 2+" });
  expect(s.meter()?.getAttribute("aria-valuenow")).toBe("0.5");
  expect(s.meter()?.querySelectorAll(".bg-primary").length).toBe(8);

  // unplugging the chosen mic changes d.mics while d.mic stays "ssl": restarts directly without a redundant test:0
  s.render({ mic: "ssl", mics: [{ id: "builtin", name: "MacBook Pro Microphone" }] });
  expect(posted).toEqual(["thismac-dictation:test:1", "thismac-dictation:test:1"]);
  expect(s.meter()?.getAttribute("aria-valuenow")).toBe("0");

  emitLevel({ level: 0.25, name: "MacBook Pro Microphone" });
  expect(s.row().textContent).toContain("Using MacBook Pro Microphone");
  expect(s.meter()?.querySelectorAll(".bg-primary").length).toBe(4);

  s.unmount();
  expect(posted).toEqual(["thismac-dictation:test:1", "thismac-dictation:test:1", "thismac-dictation:test:0"]);
});

it("shows why the microphone could not start, retries on click or window focus, and skips stop on unmount when already stopped", () => {
  const s = mount();
  emitLevel({ level: null, name: null, error: "Allow microphone access in System Settings." });

  expect(s.row().textContent).toContain("Allow microphone access in System Settings.");
  expect(s.actionButton()?.textContent).toBe("Retry");

  // clicking Retry clears the error and starts a new attempt
  act(() => s.actionButton()!.click());
  expect(s.row().textContent).not.toContain("Allow microphone access in System Settings.");
  expect(posted).toEqual(["thismac-dictation:test:1", "thismac-dictation:test:1"]);

  // returning focus after another failure also retries automatically
  emitLevel({ level: null, name: null, error: "Allow microphone access in System Settings." });
  act(() => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(posted).toEqual(["thismac-dictation:test:1", "thismac-dictation:test:1", "thismac-dictation:test:1"]);

  // if already stopped on error, unmount does not send a redundant test:0
  emitLevel({ level: null, name: null, error: "Allow microphone access in System Settings." });
  s.unmount();
  expect(posted).toEqual(["thismac-dictation:test:1", "thismac-dictation:test:1", "thismac-dictation:test:1"]);
});

it("restarts when System default is chosen and macOS switches the default input", () => {
  const s = mount({ mic: "", defaultMic: "builtin" });
  expect(s.row().textContent).toContain("System default (MacBook Pro Microphone)");
  emitLevel({ level: 0.2, name: "MacBook Pro Microphone" });
  expect(s.meter()?.getAttribute("aria-valuenow")).toBe("0.2");

  // user switches macOS default input without plugging/unplugging any device
  s.render({ mic: "", defaultMic: "ssl" });
  expect(posted).toEqual(["thismac-dictation:test:1", "thismac-dictation:test:1"]);
  expect(s.row().textContent).toContain("System default (SSL 2+)");
  expect(s.meter()?.getAttribute("aria-valuenow")).toBe("0");
});

it("pauses on hide, resumes on show, and offers Resume when stopped without an error", () => {
  const s = mount();
  emitLevel({ level: 0.5, name: "SSL 2+" });

  setVisible(false);
  expect(posted).toEqual(["thismac-dictation:test:1", "thismac-dictation:test:0"]);
  expect(s.meter()?.getAttribute("aria-valuenow")).toBe("0");

  setVisible(true);
  expect(posted).toEqual(["thismac-dictation:test:1", "thismac-dictation:test:0", "thismac-dictation:test:1"]);

  // Mac app stopped the meter (e.g. dictation started) with no error
  emitLevel({ level: null, name: null, error: null });
  expect(s.actionButton()?.textContent).toBe("Resume");
  act(() => s.actionButton()!.click());
  expect(posted).toEqual(["thismac-dictation:test:1", "thismac-dictation:test:0", "thismac-dictation:test:1", "thismac-dictation:test:1"]);
});

it("renders the microphone selector without metering on older Mac apps and starts once when metering appears", () => {
  const s = mount({ test: undefined, mic: "ssl" });
  expect(s.row()).toBeTruthy();
  expect(s.meter()).toBeNull();
  expect(posted).toEqual([]);

  // fresh state brings both test: true and a different mic: starts once, not twice
  s.render({ test: true, mic: "builtin" });
  expect(s.meter()).toBeTruthy();
  expect(posted).toEqual(["thismac-dictation:test:1"]);
});

it("stops after the blur grace period when unfocused and resumes on focus", () => {
  vi.useFakeTimers();
  try {
    const s = mount();
    emitLevel({ level: 0.5, name: "SSL 2+" });

    // brief blur (e.g. tweaking gain in another app) stays live if focus returns before 30s
    act(() => window.dispatchEvent(new Event("blur")));
    act(() => vi.advanceTimersByTime(15_000));
    expect(posted).toEqual(["thismac-dictation:test:1"]);
    act(() => window.dispatchEvent(new Event("focus")));
    act(() => vi.advanceTimersByTime(30_000));
    expect(posted).toEqual(["thismac-dictation:test:1"]);

    // staying unfocused for 30s stops the mic so background windows don't hold it open
    act(() => window.dispatchEvent(new Event("blur")));
    act(() => vi.advanceTimersByTime(30_000));
    expect(posted).toEqual(["thismac-dictation:test:1", "thismac-dictation:test:0"]);
    expect(s.meter()?.getAttribute("aria-valuenow")).toBe("0");
    expect(s.actionButton()?.textContent).toBe("Resume");

    // focusing the window resumes automatically
    act(() => window.dispatchEvent(new Event("focus")));
    expect(posted).toEqual(["thismac-dictation:test:1", "thismac-dictation:test:0", "thismac-dictation:test:1"]);
  } finally {
    vi.useRealTimers();
  }
});
