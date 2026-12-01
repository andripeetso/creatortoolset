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

describe("AddProviderDialog interactive behaviour", () => {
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
    // start installing Antigravity
    await act(async () => {
      findButton("Add provider")!.click();
    });
    expect(onInstall).toHaveBeenCalledWith("antigravity");

    // while Antigravity is downloading, switch to Codex: submit button shows Add provider (not Downloading)
    await render((d) => (d === "antigravity" ? "Downloading 40%" : undefined));
    const codexTile = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.includes("Codex"));
    await act(async () => {
      codexTile!.click();
    });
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
    expect(nameInput?.value).toBe("Antigravity (default)");
  });
});
