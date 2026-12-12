// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { useScreenExport } from "@/lib/screen-export-jobs";
import { ScreenRecordingEditor } from "./ScreenRecordingEditor";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("keeps a failed recording export below the Mac toolbar and lets the user dismiss it", async () => {
  const slot = document.createElement("header");
  const host = document.createElement("div");
  const root = createRoot(host);
  const href = "/record/one";
  const meta = { name: "Recording", duration: 10, width: 1280, height: 720 };
  try {
    await act(async () => root.render(
      <ScreenRecordingEditor
        embedded barSlot={slot} href={href} meta={meta} actions={[]}
        source={{
          name: meta.name, url: "blob:recording", cameraUrl: null, saveLook() {},
          load: async () => ({
            events: { ...meta, v: 1, moves: [], clicks: [], dead: { inset: [0, 0, 0, 0], radius: 0 } },
            look: null,
          }),
        }}
      />,
    ));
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
