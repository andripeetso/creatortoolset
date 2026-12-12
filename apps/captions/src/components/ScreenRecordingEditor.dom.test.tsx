// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { localSource } from "@/lib/screen-source";
import { defaultLook } from "@/lib/screen-recording";
import { useScreenExport } from "@/lib/screen-export-jobs";
import { ScreenRecordingEditor } from "./ScreenRecordingEditor";
import { DropdownMenuItem } from "./ui/dropdown-menu";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("waits for the matching Mac save receipt and reports rejected writes", async () => {
  const rec = { id: "demo", name: "Demo", createdAt: 1, durationMs: 4000, width: 1280, height: 720, camera: false };
  const source = localSource(rec);
  const look = defaultLook({ v: 1, width: 1280, height: 720, clicks: [], moves: [] }, 4);
  const postMessage = vi.fn();
  document.documentElement.dataset.macRecordEdits = "1";
  vi.stubGlobal("webkit", { messageHandlers: { window: { postMessage } } });
  try {
    const send = (run: string, saved: boolean) =>
      window.dispatchEvent(new CustomEvent("mac-record-saved", { detail: { run, saved } }));
    const failed = source.saveLook(look);
    send("another-recording", true);
    send(postMessage.mock.calls[0][0].split(":")[2], false);
    await expect(failed).rejects.toThrow("Could not save");
    const next = source.saveLook(look);
    send(postMessage.mock.calls[1][0].split(":")[2], true);
    await expect(next).resolves.toBeUndefined();
  } finally {
    delete document.documentElement.dataset.macRecordEdits;
    vi.unstubAllGlobals();
  }
});

it("offers the edit and originals under one Export button, then confirms only the chosen destination", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const slot = document.body.appendChild(document.createElement("header"));
  const root = createRoot(host);
  const meta = { name: "Demo", duration: 6, width: 640, height: 360 };
  try {
    await act(async () => root.render(
      <ScreenRecordingEditor embedded barSlot={slot} href="/record/demo" meta={meta}
        actions={[
          { label: "Export as a file", primary: true, run: async () => {} },
          { label: "Send to Review", title: "Also in the Media Library.", run: async () => {} },
        ]}
        original={<DropdownMenuItem>Save the streams…</DropdownMenuItem>}
        destination="Tiny Acrobatics"
        source={{
          name: meta.name, url: "blob:recording", cameraUrl: null, saveLook() {},
          load: async () => ({
            events: { ...meta, v: 1, moves: [], clicks: [], dead: { inset: [0, 0, 0, 0], radius: 0 } },
            look: null,
          }),
        }}
      />,
    ));
    expect(slot.querySelectorAll("button")).toHaveLength(1);
    const button = slot.querySelector("button")!;
    await act(async () => { button.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    const items = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    expect(items.map((el) => el.textContent?.trim())).toEqual(["Export as a file…", "Send to Review…", "Original recording"]);
    await act(async () => items[1].click());
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Tiny Acrobatics");
    expect(dialog.textContent).toContain("Also in the Media Library");
    expect(dialog.textContent).not.toContain("Export as a file");
    expect(dialog.querySelector("h2")?.textContent).toBe("Send to Review");
    expect(document.querySelector('[role="menu"]')).toBeNull();
    const cancel = Array.from(dialog.querySelectorAll("button")).find((b) => b.textContent === "Cancel")!;
    await act(async () => cancel.click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.body.style.pointerEvents).not.toBe("none");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    slot.remove();
  }
});

it("shows load and export warnings below the Mac toolbar and lets the user dismiss them", async () => {
  const slot = document.createElement("header");
  const host = document.createElement("div");
  const root = createRoot(host);
  const href = "/record/one";
  const warning = "Could not load the saved edits. Key presses are hidden.";
  const meta = { name: "Recording", duration: 10, width: 1280, height: 720 };
  try {
    await act(async () => root.render(
      <ScreenRecordingEditor
        embedded barSlot={slot} href={href} meta={meta} actions={[]}
        source={{
          name: meta.name, url: "blob:recording", cameraUrl: null, saveLook() {},
          load: async () => ({
            events: { ...meta, v: 1, moves: [], clicks: [], dead: { inset: [0, 0, 0, 0], radius: 0 } },
            look: { keyboard: "off" }, warning,
          }),
        }}
      />,
    ));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(warning);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Dismiss error"]')!.click());
    const message = "Could not export the recording because its video format is unsupported";
    await act(async () => useScreenExport.setState({ error: { href, message } }));
    expect(slot.textContent).toContain("Export");
    expect(slot.textContent).not.toContain(message);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(message);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Dismiss error"]')!.click());
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(useScreenExport.getState().error).toBeNull();
  } finally {
    await act(async () => root.unmount());
    useScreenExport.setState({ error: null });
  }
});
