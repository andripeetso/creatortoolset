// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { useAuth } from "@/lib/auth";
import { useWorkspace } from "@/lib/workspace";
import { AppBar } from "./AppBar";

let root: Root;
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  delete document.documentElement.dataset.macThisMac;
  useAuth.setState(useAuth.getInitialState());
  useWorkspace.setState(useWorkspace.getInitialState());
  vi.unstubAllGlobals();
});

async function renderBar(mac: boolean) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  if (mac) document.documentElement.dataset.macThisMac = "1";
  useAuth.setState({ required: true, kind: "server", me: { username: "sam", role: "admin", cloud: false, off: [] } });
  useWorkspace.setState({ loaded: true });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(
    <MemoryRouter initialEntries={["/record/r1"]}>
      <AppBar tool="Screen Recorder" to="/record" trail="Studio recording" account={false} workspace>
        <button>Export</button>
      </AppBar>
    </MemoryRouter>,
  ));
}

it("keeps Mac project actions before the workspace in tab order and groups the tool menu like Home", async () => {
  await renderBar(true);
  expect(document.querySelector("[data-bar-actions] button")?.textContent).toBe("Export");
  expect(document.querySelector("[data-project-switcher]")).toBeTruthy();
  expect(document.querySelector("[data-bar-trail] [title]")?.getAttribute("title")).toBe("Studio recording");

  const tools = document.querySelector<HTMLButtonElement>("[data-page-title] button")!;
  await act(async () => { tools.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
  const menu = document.querySelector('[role="menu"]')!;
  expect(menu.textContent).toContain("Plan");
  expect(menu.textContent).toContain("Make");
  expect(menu.querySelector('[aria-current="page"]')?.getAttribute("href")).toBe("/record");
});

it("retains the workspace first on the plain page", async () => {
  await renderBar(false);
  expect(document.querySelector("[data-bar-actions] button")?.hasAttribute("data-project-switcher")).toBe(true);
});
