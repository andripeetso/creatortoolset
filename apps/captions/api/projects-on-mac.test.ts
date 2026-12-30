import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

/**
 * A Caption Studio clip the Mac app keeps where it is: linked to the Media Library version it was added as, none of it
 * sent here. The computer that holds the file makes the editing copy from it there, and renders from it there too, also
 * with the server's video work on (the server has nothing to render from).
 */

const root = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "projects-on-mac-"));
mkdirSync(path.join(root, "data"));
process.env.DATA_DIR = path.join(root, "data");
process.env.APP_SECRET = "projects-on-mac-test-secret";
delete process.env.CT_LOCAL;
delete process.env.CT_MODE;
vi.mock("./plugins.gen", () => ({ serverPlugins: [] }));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const app = (await import("./boot")).default;
const { createUser } = await import("./users");
const { taskFor } = await import("./work/tasks");
const { writeServerWork } = await import("./work/server-work");

const signIn = async (name: string) => {
  createUser(name, "password1");
  const login = await app.request("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: name, password: "password1" }) });
  return { "content-type": "application/json", cookie: login.headers.get("set-cookie")!.split(";")[0]! };
};
const send = async <T>(headers: Record<string, string>, url: string, body?: unknown) => {
  const res = await app.request(url, { method: body === undefined ? "GET" : "POST", headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, body: (await res.json().catch(() => null)) as T };
};

const tiny = await signIn("tiny");
const other = await signIn("other");
const mac = (await send<{ device: { id: string } }>(tiny, "/api/devices", { name: "Tiny Mac" })).body.device.id;
const at = "/Volumes/Tiny Drive/Tiny Acrobatics take 2.mov";
/** A file the Mac app indexed where it is (api/library/on-mac.ts): its version id. */
const onMac = async (who: Record<string, string>, device?: string, path = at, quick = "a") => {
  const lib = (await send<{ libraries: { id: string }[] }>(who, "/api/library")).body.libraries[0]!.id;
  const made = await send<{ versionId: string }>(who, `/api/library/${lib}/on-mac`, { name: "Tiny Acrobatics take 2.mov", path, size: 1234, quick: quick.repeat(64), frames: [], ...(device ? { device } : {}) });
  expect(made.status).toBe(200);
  return made.body.versionId;
};
const project = "11111111-1111-4111-8111-111111111111";
const clip = "22222222-2222-4222-8222-222222222222";

describe("a clip kept on the Mac", () => {
  it("links to its Media Library version with nothing uploaded, and its computer makes the editing copy", async () => {
    const versionId = await onMac(tiny, mac);
    const made = await send<{ id: string }>(tiny, "/api/projects/draft", { name: "Tiny Acrobatics", clips: [{ id: clip, name: "take 2" }] });
    expect(made.status).toBe(200);
    const id = made.body.id;
    const status = () => send<{ linked: boolean; complete: boolean; hasOriginal: boolean }>(tiny, `/api/projects/${id}/clips/${clip}/original/status`);
    expect((await status()).body).toMatchObject({ linked: false, complete: false });

    // someone else's clip is not theirs to link
    expect((await send(tiny, `/api/projects/${id}/clips/${clip}/library`, { versionId: await onMac(other) })).status).toBe(404);
    expect((await send(tiny, `/api/projects/${project}/clips/${clip}/library`, { versionId })).status).toBe(404);

    // a file no computer of theirs is known to hold (a Mac app not paired here) is not linked: the page uploads it
    const unheld = await onMac(tiny, undefined, "/Volumes/Tiny Drive/Tiny Acrobatics take 3.mov", "b");
    expect((await send(tiny, `/api/projects/${id}/clips/${clip}/library`, { versionId: unheld })).status).toBe(409);
    expect((await status()).body).toMatchObject({ linked: false, complete: false });

    const linked = await send<{ linked: boolean; hasOriginal: boolean }>(tiny, `/api/projects/${id}/clips/${clip}/library`, { versionId });
    expect(linked).toMatchObject({ status: 200, body: { linked: true, hasOriginal: true } });
    expect((await send(tiny, `/api/projects/${id}`)).body).toMatchObject({
      clips: [{ media: { libraryId: expect.any(String), versionId } }],
    });
    // the page uploads nothing for it, on this load or the next
    expect((await status()).body).toMatchObject({ linked: true, complete: true, hasOriginal: true });
    await vi.waitFor(() => expect(taskFor("caption-ingest", `${id}/${clip}`)).toMatchObject({ state: "queued", input: { device: mac, paths: { original: at } } }));

    // a render: started with no copy here, and only that computer takes it, with the server's video work on too
    writeServerWork({ on: true });
    try {
      const job = await send<{ id: string }>(tiny, "/api/exports", { kind: "burn", engine: "native", format: "h264", ass: "[Script Info]\n", name: "Tiny Acrobatics", duration: 1, width: 64, height: 64, fps: 10, projectId: id, clipId: clip });
      expect(job.status, JSON.stringify(job.body)).toBe(200);
      await vi.waitFor(() => expect(taskFor("export", job.body.id)).toMatchObject({ state: "queued", input: { device: mac, paths: { source: at } } }));
    } finally {
      writeServerWork({ on: false });
    }
  });
});
