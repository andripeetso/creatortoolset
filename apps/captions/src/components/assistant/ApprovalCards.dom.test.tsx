// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { AssistantApproval } from "@contracts/assistant";
import { setDialogHost, type DialogAsk } from "@/lib/dialogs";
import { useWorkPrefs } from "@/lib/setup";
import { ApprovalCards } from "./ApprovalCards";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
afterEach(() => {
  act(() => root.unmount());
  delete document.documentElement.dataset.macThisMac;
  document.body.innerHTML = "";
  setDialogHost(null);
  vi.unstubAllGlobals();
  useWorkPrefs.setState({ prefs: null });
});

const waiting: AssistantApproval = {
  id: "ask-1",
  tool: "Bash",
  summary: "Run a command",
  detail: "echo hi",
  at: 1,
  status: "waiting",
};

async function mount(a: AssistantApproval = waiting) {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<ApprovalCards approvals={[a]} />));
}

function button(label: string): HTMLButtonElement {
  const b = [...document.querySelectorAll<HTMLButtonElement>("button")].find((el) => el.textContent === label);
  if (!b) throw new Error(`missing button ${label}`);
  return b;
}

it.each(["Assistant", "General"])("Allow all points to %s and does nothing when cancelled", async (section) => {
  if (section === "Assistant") document.documentElement.dataset.macThisMac = "1";
  const asks: DialogAsk[] = [];
  setDialogHost((ask) => {
    asks.push(ask);
    ask.done(false);
  });
  const fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);

  await mount();
  await act(async () => button("Allow all").click());

  expect(asks).toHaveLength(1);
  expect(asks[0].body).toContain(`Settings → ${section} → Command approvals`);
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(button("Allow all")).toBeTruthy();
});

it("Allow all approves the card and saves macPermissions: allow once confirmed", async () => {
  setDialogHost((ask) => ask.done(true));
  const calls: Array<{ url: string; method?: string; body?: string }> = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method, body: typeof init?.body === "string" ? init.body : undefined });
    if (String(url) === "/api/assistant/approvals/ask-1") return Response.json({ ok: true });
    if (String(url) === "/api/work-prefs") return Response.json({ macPermissions: "allow" });
    return new Response(null, { status: 404 });
  });

  await mount();
  await act(async () => button("Allow all").click());

  expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
    "POST /api/assistant/approvals/ask-1",
    "PUT /api/work-prefs",
  ]);
  expect(JSON.parse(calls[0].body!)).toEqual({ allow: true });
  expect(JSON.parse(calls[1].body!)).toEqual({ macPermissions: "allow" });
  expect(document.body.textContent).toContain("Allowed");
});

it("Allow all does not save macPermissions: allow when the approval card already expired", async () => {
  setDialogHost((ask) => ask.done(true));
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    calls.push(String(url));
    if (String(url) === "/api/assistant/approvals/ask-1") {
      return Response.json({ error: "Expired after 10 minutes" }, { status: 409 });
    }
    return new Response(null, { status: 404 });
  });

  await mount();
  await act(async () => button("Allow all").click());

  expect(calls).toEqual(["/api/assistant/approvals/ask-1"]);
  expect(document.body.textContent).toContain("Expired after 10 minutes");
  expect(button("Allow all")).toBeTruthy();
});

it("Allow all keeps the card Allowed and shows an error if saving the preference fails", async () => {
  setDialogHost((ask) => ask.done(true));
  vi.stubGlobal("fetch", async (url: string) => {
    if (String(url) === "/api/assistant/approvals/ask-1") return Response.json({ ok: true });
    if (String(url) === "/api/work-prefs") return Response.json({ error: "disk full" }, { status: 500 });
    return new Response(null, { status: 404 });
  });

  await mount();
  await act(async () => button("Allow all").click());

  expect(document.body.textContent).toContain("Allowed");
  expect(document.body.textContent).toContain("could not save Allow all preference");
});
