// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import { ReportProblemDialog } from "./ReportProblemDialog";

const postMessage = vi.hoisted(() => vi.fn());
vi.mock("@/lib/thisMac", () => ({ thisMacBridge: () => ({ postMessage }) }));

it("previews recent Mac activity on a remote server and sends that snapshot only on Send", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const mac = { at: 7, kind: "web-terminated", status: 0, count: 0 };
  const remote = { at: 4, kind: "provider-test", outcome: "failed" };
  postMessage.mockResolvedValue({ incidents: [{ ...mac, enabled: false, id: "private" }] });
  const requests = vi.fn(async (_url: string, init?: RequestInit) =>
    Response.json(init?.method === "POST" ? { ref: "ok" } : { incidents: [remote] }));
  vi.stubGlobal("fetch", requests);
  const div = document.body.appendChild(document.createElement("div"));
  const root = createRoot(div);
  try {
    await act(async () => root.render(<MemoryRouter><ReportProblemDialog onClose={() => {}} /></MemoryRouter>));
    expect(postMessage).toHaveBeenCalledWith("recent-incidents");
    expect(requests).toHaveBeenCalledTimes(1);
    const preview = JSON.parse(document.querySelector("pre")!.textContent!);
    expect(preview.incidents).toEqual([remote, mac]);
    const input = document.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "Page reloaded");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => document.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    const sent = JSON.parse(String(requests.mock.calls[1]?.[1]?.body));
    expect(sent).toMatchObject({ what: "Page reloaded", send: true, incidents: preview.incidents });
  } finally {
    act(() => root.unmount());
    div.remove();
    vi.unstubAllGlobals();
  }
});
