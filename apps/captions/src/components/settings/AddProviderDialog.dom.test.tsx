// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DRIVERS, type DriverCatalog, type MacReport, type ProviderInstance } from "@contracts/providers";
import { AddProviderDialog } from "./AddProviderDialog";

const catalog: DriverCatalog = {
  drivers: DRIVERS.map((d) => ({
    id: d.id,
    label: d.label,
    featured: d.featured,
    runs: d.id === "antigravity" || d.id === "gemini" || d.id === "codex",
    devices: [],
  })),
};

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(catalog), { status: 200, headers: { "Content-Type": "application/json" } })),
  );
});

afterEach(async () => {
  if (root) {
    await act(async () => root!.unmount());
    root = null;
  }
  host?.remove();
  host = null;
  vi.unstubAllGlobals();
});

const findButton = (text: string) =>
  Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === text);

const click = async (text: string) => act(async () => { findButton(text)!.click(); });

describe("AddProviderDialog interactive behaviour", () => {
  it("does not add or sign in when an installation finishes after Cancel", async () => {
    let finish!: (result: true) => void;
    const install = new Promise<true>((resolve) => { finish = resolve; });
    const onAdd = vi.fn();
    const onClose = vi.fn();
    const signIn = vi.fn();
    await act(async () => {
      root!.render(
        <AddProviderDialog deviceName="Studio Mac" initialDriver="codex" instances={[]}
          report={{ at: 1, drivers: [{ driver: "codex", installed: false }], homes: [] }}
          onClose={onClose} onAdd={onAdd} signInFor={() => signIn} canInstall={() => true} onInstall={() => install} />,
      );
    });
    await click("Next");
    await click("Install and add");
    await click("Cancel");
    expect(onClose).toHaveBeenCalledOnce();
    await act(async () => { finish(true); });
    expect(onAdd).not.toHaveBeenCalled();
    expect(signIn).not.toHaveBeenCalled();
  });

  it("keeps the dialog open and routes errors cleanly when the user switches tools mid-install", async () => {
    let finishInstall!: (v: true | string) => void;
    const onInstall = vi.fn(() => new Promise<true | string>((r) => (finishInstall = r)));
    const added: ProviderInstance[] = [];
    const onAdd = vi.fn(async (inst: ProviderInstance) => {
      added.push(inst);
    });
    const onClose = vi.fn();
    const onBackgroundError = vi.fn();
    const report: MacReport = {
      at: 1,
      drivers: [
        { driver: "antigravity", installed: false },
        { driver: "codex", installed: true },
      ],
      homes: [],
    };

    const render = async (installing?: (d: string) => string | undefined) => {
      await act(async () => {
        root!.render(
          <AddProviderDialog
            deviceName="Studio Mac"
            report={report}
            instances={[]}
            initialDriver="antigravity"
            onClose={onClose}
            onAdd={onAdd}
            onBackgroundError={onBackgroundError}
            canInstall={(d) => d === "antigravity"}
            onInstall={onInstall}
            installing={installing}
          />,
        );
      });
    };

    await render();
    await click("Next");
    await click("Install and add");
    expect(onInstall).toHaveBeenCalledWith("antigravity");

    // while Antigravity is downloading, switch to Codex: submit button shows Add provider (not Downloading)
    await render((d) => (d === "antigravity" ? "Downloading 40%" : undefined));
    await click("Provider");
    const codexTile = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.includes("Codex"));
    await act(async () => {
      codexTile!.click();
    });
    await click("Next");
    await click("Next");
    const submitBtn = findButton("Add provider");
    expect(submitBtn).toBeTruthy();
    expect(submitBtn!.disabled).toBe(false);

    // Antigravity's install fails while Codex is picked: error goes to onBackgroundError, NOT shown under Codex
    await act(async () => {
      finishInstall("Network disconnected");
      await Promise.resolve();
    });
    expect(onBackgroundError).toHaveBeenCalledWith("Network disconnected");
    expect(document.body.textContent).not.toContain("Network disconnected");
    expect(onClose).not.toHaveBeenCalled();

    // Codex still submits cleanly
    await act(async () => {
      findButton("Add provider")!.click();
    });
    expect(added.map((i) => i.driver)).toEqual(["codex"]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows the default and the one other login, keeping its own models through Back", async () => {
    const home = "/Users/me/.codex-work";
    const report: MacReport = {
      at: 1,
      drivers: [{ driver: "codex", installed: true, signedIn: false, models: ["personal-model"] }],
      homes: [{ driver: "codex", home, models: ["work-model"], modelInfo: [{ id: "work-model", name: "Work model", efforts: [] }] }],
    };
    const onAdd = vi.fn(async (inst: ProviderInstance) => ({ ...inst, id: "saved" }));
    const onAdded = vi.fn();
    const signIn = vi.fn();
    await act(async () => {
      root!.render(<AddProviderDialog deviceName="Studio Mac" report={report} instances={[]} initialDriver="codex"
        onClose={() => {}} onAdd={onAdd} onAdded={onAdded} signInFor={() => signIn} />);
    });
    const folders = document.querySelectorAll<HTMLInputElement>('input[name="folder"]');
    expect(folders[0]!.checked).toBe(true);
    await act(async () => { folders[1]!.click(); });
    await click("Next");
    expect(document.body.textContent).toContain("Work model");
    expect(document.body.textContent).not.toContain("Thinking");
    await click("Back");
    expect(document.querySelectorAll<HTMLInputElement>('input[name="folder"]')[1]!.checked).toBe(true);
    await click("Next");
    expect(onAdd).not.toHaveBeenCalled();
    await click("Add provider");
    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ name: "Codex (work)", home, model: "work-model" }));
    expect(onAdded).toHaveBeenCalledWith(expect.objectContaining({ id: "saved" }));
    expect(signIn).not.toHaveBeenCalled();
  });

  it("steers anyone picking Gemini to Antigravity with a one-click switch", async () => {
    const report: MacReport = {
      at: 1,
      drivers: [
        { driver: "gemini", installed: true },
        { driver: "antigravity", installed: false },
      ],
      homes: [],
    };

    await act(async () => {
      root!.render(
        <AddProviderDialog
          deviceName="Studio Mac"
          report={report}
          instances={[]}
          initialDriver="gemini"
          onClose={() => {}}
          onAdd={async () => {}}
        />,
      );
    });

    expect(document.body.textContent).toContain("Use Antigravity for Google models instead");
    const switchBtn = findButton("Use Antigravity");
    expect(switchBtn).toBeTruthy();

    await act(async () => {
      switchBtn!.click();
    });
    // switched to Antigravity: banner disappears and Name defaults to Antigravity
    expect(document.body.textContent).not.toContain("Use Antigravity for Google models instead");
    const nameInput = document.querySelector<HTMLInputElement>('input[aria-label="Name"]');
    expect(nameInput?.value).toBe("Antigravity");
  });
});
