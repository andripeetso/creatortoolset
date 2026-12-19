// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@/lib/providers", () => ({
  useProviders: () => ({ data: { devices: [{ id: "pc", work: { library: true }, report: { machine: { os: "linux" } } }] } }),
}));
const call = vi.fn();
const list = vi.fn();
vi.mock("./StorageRows", () => ({ call: (...args: unknown[]) => call(...args) }));
vi.mock("@/lib/library", () => ({ listLibraries: () => list() }));
const { LibraryWork } = await import("./LibraryWork");

it("does not submit an empty library list on a slow response, supports retry and waits for saves", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const switches = () => Array.from(host.querySelectorAll<HTMLButtonElement>('[role="switch"]'));
  let finishList!: (value: unknown) => void;
  let finishSave!: (value: unknown) => void;
  call.mockResolvedValueOnce({}).mockResolvedValueOnce({}).mockImplementationOnce(() => new Promise((done) => { finishSave = done; }));
  list.mockRejectedValueOnce(new Error("Disconnected")).mockImplementationOnce(() => new Promise((done) => { finishList = done; }));
  try {
    await act(async () => root.render(<LibraryWork device="pc" />));
    expect(host.textContent).toContain("Disconnected");
    expect(switches()).toHaveLength(0);
    await act(async () => host.querySelector("button")!.click());
    expect(host.textContent).toContain("Loading libraries");
    expect(switches()).toHaveLength(0);
    await act(async () => finishList([{ id: "one" }, { id: "two" }, { id: "shared", readOnly: true }]));
    await act(async () => switches()[0]!.click());
    expect(call).toHaveBeenLastCalledWith("/api/devices/balance", "PUT", { libraries: { pc: ["one", "two"] } });
    expect(switches().every((s) => s.disabled)).toBe(true);
    await act(async () => switches()[1]!.click());
    expect(call).toHaveBeenCalledTimes(3);
    await act(async () => finishSave({ libraries: { pc: ["one", "two"] } }));
    expect(switches()).toHaveLength(4);
    expect(switches().every((s) => !s.disabled)).toBe(true);
  } finally {
    await act(async () => root.unmount());
  }
});
