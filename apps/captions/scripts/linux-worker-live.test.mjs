import { Window } from "happy-dom";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "worker-live-"));
const { pairDevice, deviceOf } = await import("../api/lib/devices");
const { currentSeq, syncApp } = await import("../api/lib/sync");
const { CLAIM_POLL } = await import("../api/work/routes");
const { devicesApp } = await import("../api/devices");
const { providersApp } = await import("../api/providers");
// Use Node for the real worker routes (including SQLite) and a page for React.
const page = new Window();
for (const key of ["window", "document", "navigator", "localStorage", "HTMLElement", "Node", "MutationObserver", "getComputedStyle"]) {
  vi.stubGlobal(key, page[key]);
}
const { HelperSetup } = await import("../src/components/setup/HelperStep");
const { startSync, stopSync } = await import("../src/lib/sync");
const { useAuth } = await import("../src/lib/auth");
const { WORK_V } = await import("../contracts/work");
const me = { username: "tinyacrobatics", role: "user" };
const app = new Hono();
app.use("*", async (c, next) => { c.set("user", me); await next(); });
app.route("/api/devices", devicesApp);
app.route("/api/providers", providersApp);
app.route("/api/sync", syncApp);
CLAIM_POLL.holdMs = 0;

it("an open setup screen receives an actual change of work without a reload or notifications on every claim", async () => {
  const { device, token } = pairDevice(me.username, "Video PC");
  const machine = { os: "linux", host: "studio", cpus: 8, memGb: 16, freeGb: 12, load: 0 };
  const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
  const claim = async (work) => {
    const r = await app.request("/api/devices/relay/work/claim", {
      method: "POST", headers, body: JSON.stringify({ machine, v: WORK_V, library: true, steps: [], release: "1.2.3", ...work }),
    });
    expect(r.status).toBe(200);
  };
  expect((await app.request("/api/devices/relay/identity")).status).toBe(401);
  expect(await (await app.request("/api/devices/relay/identity", { headers })).json()).toEqual({ id: device.id });
  const reportRelease = (release) => app.request("/api/devices/relay/worker-release", { method: "PUT", headers, body: JSON.stringify({ release }) });
  expect((await reportRelease("latest")).status).toBe(400);
  expect((await reportRelease("1.2.2")).status).toBe(200);
  expect(deviceOf(device.id).workerRelease).toBe("1.2.2");
  await claim({ libraryOnly: true, lowDisk: true });
  expect(deviceOf(device.id)).toMatchObject({ workerRelease: "1.2.3", report: { machine: { os: "linux" } }, work: { libraryOnly: true, library: true } });
  await claim({ libraryOnly: true });
  const host = document.createElement("div");
  const root = createRoot(host);
  useAuth.setState({ me });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("BroadcastChannel", undefined);
  // Feed the server's event stream to the real page subscription without opening a network port.
  const stream = (await app.request("/api/sync/events")).body.getReader();
  const source = new EventTarget();
  vi.stubGlobal("EventSource", class { constructor() { return Object.assign(source, { close() {} }); } });
  const relay = async () => {
    const { value } = await stream.read();
    const message = new TextDecoder().decode(value);
    source.dispatchEvent(new MessageEvent(message.match(/^event: (.+)$/m)[1], { data: message.match(/^data: (.+)$/m)[1] }));
  };
  let reads = 0;
  vi.stubGlobal("fetch", async (path) => {
    if (path.startsWith("/api/devices/storage")) return Response.json({ folders: [] });
    const r = await app.request(path);
    if (path === "/api/providers") reads++;
    return r;
  });
  try {
    startSync();
    await relay();
    await act(async () => root.render(createElement(HelperSetup, { device: device.id, version: "1.2.3" })));
    expect(host.textContent).toContain("Media Library only");
    expect(host.textContent).not.toMatch(/Test run|Update Creator Toolset|Match this Mac/);
    const before = currentSeq();
    await claim({ libraryOnly: true });
    expect(currentSeq()).toBe(before);
    await claim({ tasks: ["review-frame"] });
    expect(currentSeq()).toBeGreaterThan(before);
    await act(async () => {
      await relay();
      await vi.waitFor(() => expect(reads).toBeGreaterThan(1), { timeout: 2000 });
    });
    expect(host.textContent).toContain("Media Library and Editor");
    await claim({ libraryOnly: true, lowDisk: true });
    const work = deviceOf(device.id).work;
    expect(work.libraryOnly).toBe(true);
    expect(work.tasks).toBeUndefined();
  } finally {
    stopSync();
    await stream.cancel();
    await act(async () => root.unmount());
    await page.close();
    vi.unstubAllGlobals();
  }
});
