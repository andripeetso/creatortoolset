import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, expect, it, vi } from "vitest";
import type { AuthVars } from "./auth";

// A cut whose footage nobody has blurred yet (an editor files it with notBlurred): Review says so, only its owner
// approves it, as filmed, and in a workspace with Blur faces on no share link or download goes on for it. Under Blur faces
// Review keeps only a cut its filer blurred (upload-gate.ts mayLeave).
const dataDir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "review-blur-"));
process.env.DATA_DIR = dataDir;
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));
const STORE = "eeeeeeee-0000-4000-8000-0000000000b1";
const OWN = "eeeeeeee-0000-4000-8000-0000000000b2";
// a workspace a plug-in serves itself (a footage store, the studio's catalog), with no Blur faces of its own yet
const PLUGGED = "eeeeeeee-0000-4000-8000-0000000000b3";

const { reviewApp, addVersion, reviewJobsDone } = await import("./review");
const { inRequestWorkspace } = await import("./lib/workspace-scope");
const { libraryDb } = await import("./library/db");
const { REFUSED_BLUR } = await import("./library/upload-gate");
const { workspaceScope } = await import("./lib/workshop/workspace");
(await import("./lib/plugin")).mountPlugins(new Hono(), [{ id: "store", uploadsTo: async () => (workspaceScope.getStore()?.id === PLUGGED ? "store" : null) }]);
// the STORE workspace's Media Library, whose Blur faces each test turns on or off
libraryDb().prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('lib_store', 'ana', 'Library', 'local', ?, 0)").run(JSON.stringify({ projectId: STORE, upload: "none" }));
const blurFaces = (on: boolean) => libraryDb().prepare("UPDATE libraries SET settings = json_set(settings, '$.blurFaces', json(?)) WHERE id = 'lib_store'").run(on ? "true" : "false");

mkdirSync(path.join(dataDir, "workshop", "projects"), { recursive: true });
for (const [id, at] of [[STORE, 1], [OWN, 2], [PLUGGED, 3]] as const)
  writeFileSync(path.join(dataDir, "workshop", "projects", `${id}.json`), JSON.stringify({ id, owner: "ana", name: id, createdAt: at, updatedAt: at }));

const app = new Hono<{ Variables: AuthVars }>();
app.use("*", async (c, next) => {
  const who = c.req.header("x-as") ?? "ana";
  c.set("user", { username: who, role: who === "root" ? "admin" : "user", cloud: false, off: [] });
  await next();
});
app.use("*", inRequestWorkspace);
app.route("/", reviewApp);

const send = (method: string, body: unknown, who = "ana"): RequestInit => ({
  method,
  headers: { "content-type": "application/json", "x-as": who },
  body: JSON.stringify(body),
});
const cut = async (workspace: string, notBlurred: boolean, asset?: string, blurred = !notBlurred) => {
  const added = await addVersion(asset, { owner: "ana", name: "Cut.mp4", mime: "video/mp4", bytes: 1, workspace, ...(notBlurred ? { notBlurred } : {}), blurred }, async (dest) => writeFileSync(dest, "x"));
  await reviewJobsDone();
  return added!.meta.id;
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (r: Response | Promise<Response>): Promise<any> => (await r).json();
const asset = async (id: string) => (await json(app.request(`/assets/${id}`))).asset;

it("files an unblurred cut with its state: Review gets it on the version", async () => {
  const id = await cut(OWN, true);
  expect((await asset(id)).versions[0]).toMatchObject({ notBlurred: true });
  expect((await asset(await cut(OWN, false))).versions[0].notBlurred).toBeUndefined();
});

it("approves an unblurred cut only from its owner, as filmed", async () => {
  const id = await cut(OWN, true);
  const approve = (body: Record<string, unknown>, who?: string) => app.request(`/assets/${id}/approval`, send("POST", { status: "approved", ...body }, who));
  const no = await approve({});
  expect(no.status).toBe(409);
  expect(await json(no)).toEqual({ error: "The faces in this cut aren't blurred. Approve it as filmed?", code: "not_blurred" });
  expect((await asset(id)).approval.status).toBe("none");
  // an admin who is not its owner, and a reviewer on its link (members, say): never, confirm or not
  const admin = await approve({ asFilmed: true }, "root");
  expect(admin.status).toBe(403);
  expect(await json(admin)).toEqual({ error: "Only the owner can approve a cut whose faces aren't blurred", code: "owner_only" });
  const link = await json(app.request(`/assets/${id}`, send("PATCH", { share: { enabled: true } })));
  const guest = await app.request(`/s/${link.share.token}/approval`, send("POST", { status: "approved", asFilmed: true }, "ben"));
  expect(guest.status).toBe(403);
  expect(await json(guest)).toEqual({ error: "Only the owner can approve a cut whose faces aren't blurred", code: "owner_only" });
  expect((await asset(id)).approval.status).toBe("none");
  // the owner's confirm: approved, as filmed, with who and when
  expect((await approve({ asFilmed: true })).status).toBe(200);
  const after = await asset(id);
  expect(after.approval).toMatchObject({ status: "approved", by: "ana" });
  expect(after.versions[0].approvedAsFilmed).toMatchObject({ by: "ana", at: expect.any(Number) });
  // a later round's approval needs no new confirm; a new unblurred version does
  await app.request(`/assets/${id}/approval`, send("POST", { status: "changes" }));
  expect((await approve({})).status).toBe(200);
  await cut(OWN, true, id);
  expect((await approve({})).status).toBe(409);
  // a blurred re-cut is approved as any version is
  await cut(OWN, false, id);
  expect((await approve({})).status).toBe(200);
});

it("allows share links and downloads on Review videos and projects even when Blur faces is on", async () => {
  const id = await cut(STORE, false);
  const share = (s: Record<string, unknown>) => app.request(`/assets/${id}`, send("PATCH", { share: s }));
  expect((await share({ enabled: true })).status).toBe(200);
  await cut(STORE, true, id);
  blurFaces(true);
  try {
    for (const s of [{ enabled: true }, { download: true }]) {
      const r = await share(s);
      expect(r.status).toBe(200);
    }
    const on = (await asset(id)).share;
    expect(on).toMatchObject({ enabled: true, download: true });
    expect((await app.request(`/s/${on.token}`, { headers: { "x-as": "ben" } })).status).toBe(200);
    expect((await app.request(`/assets/${id}`)).status).toBe(200);
    expect((await json(share({ enabled: false }))).share.enabled).toBe(false);
    const project = await json(app.request("/projects", { ...send("POST", { name: "Shoot" }), headers: { "content-type": "application/json", "x-ct-workspace": STORE } }));
    await app.request(`/assets/${id}`, send("PATCH", { projectId: project.id }));
    expect((await app.request(`/projects/${project.id}`, send("PATCH", { share: { enabled: true } }))).status).toBe(200);
  } finally {
    blurFaces(false);
  }
});

it("allows share links and downloads where a plug-in serves the workspace", async () => {
  const id = await cut(PLUGGED, false);
  const share = (s: Record<string, unknown>) => app.request(`/assets/${id}`, send("PATCH", { share: s }));
  expect((await share({ enabled: true })).status).toBe(200);
  await cut(PLUGGED, true, id);
  for (const s of [{ enabled: true }, { download: true }]) {
    const r = await share(s);
    expect(r.status).toBe(200);
  }
  expect((await asset(id)).share).toMatchObject({ enabled: true, download: true });
  const project = await json(app.request("/projects", { ...send("POST", { name: "Shoot" }), headers: { "content-type": "application/json", "x-ct-workspace": PLUGGED } }));
  await app.request(`/assets/${id}`, send("PATCH", { projectId: project.id }));
  expect((await app.request(`/projects/${project.id}`, send("PATCH", { share: { enabled: true } }))).status).toBe(200);
});

it("an AI card's signed link shows a version under Blur faces when filed as blurred or as filmed", async () => {
  const { reviewVersionLeaves } = await import("./review");
  const old = await cut(STORE, false, undefined, false);
  const fine = await cut(STORE, false);
  const filmed = (await addVersion(undefined, { owner: "ana", name: "Filmed.mp4", mime: "video/mp4", bytes: 1, workspace: STORE, asFilmed: true }, async (dest) => writeFileSync(dest, "x")))!.meta.id;
  await reviewJobsDone();
  expect(await reviewVersionLeaves(old, 1)).toBe(true);
  blurFaces(true);
  try {
    expect(await reviewVersionLeaves(old, 1)).toBe(false);
    expect(await reviewVersionLeaves(fine, 1)).toBe(true);
    expect(await reviewVersionLeaves(filmed, 1)).toBe(true);
    expect(await reviewVersionLeaves(fine, 2)).toBe(false); // no such version
  } finally {
    blurFaces(false);
  }
});

it("keeps only a cut its filer blurred under Blur faces: an unblurred one, one that says nothing and a browser's upload are refused", async () => {
  blurFaces(true);
  try {
    await expect(cut(STORE, true)).rejects.toThrow(REFUSED_BLUR);
    await expect(cut(STORE, false, undefined, false)).rejects.toThrow(REFUSED_BLUR);
    const kept = await cut(STORE, false);
    expect((await asset(kept)).versions).toHaveLength(1);
    // a next version of a kept cut follows its workspace too
    await expect(cut(OWN, true, kept)).rejects.toThrow(REFUSED_BLUR);
    const up = await app.request("/uploads", { ...send("POST", { size: 4, name: "Cut.mp4" }), headers: { "content-type": "application/json", "x-ct-workspace": STORE } });
    expect(up.status).toBe(409);
    expect((await json(up)).message).toBe(REFUSED_BLUR);
    // another workspace of the same owner keeps its own rules
    expect(await cut(OWN, true)).toBeTruthy();
  } finally {
    blurFaces(false);
  }
});

it("shares an unblurred cut as before where Blur faces is off, and a blurred one everywhere", async () => {
  const mine = await cut(OWN, true);
  expect((await json(app.request(`/assets/${mine}`, send("PATCH", { share: { enabled: true, download: true } })))).share).toMatchObject({ enabled: true, download: true });
  const blurred = await cut(STORE, false);
  expect((await json(app.request(`/assets/${blurred}`, send("PATCH", { share: { enabled: true, download: true } })))).share).toMatchObject({ enabled: true, download: true });
  expect((await app.request(`/assets/${blurred}/approval`, send("POST", { status: "approved" }))).status).toBe(200);
});

it("under Blur faces a teammate who may see the edit sees an as-filmed cut and a share link to it works", async () => {
  blurFaces(true);
  try {
    const added = await addVersion(undefined, { owner: "ana", name: "Team cut.mp4", mime: "video/mp4", bytes: 1, workspace: STORE, asFilmed: true, draft: { edit: "e_team", name: "v1" } }, async (dest) => writeFileSync(dest, "x"));
    await reviewJobsDone();
    const id = added!.meta.id;
    const v = (await asset(id)).versions[0];
    expect(v.asFilmed).toBe(true);
    expect(v.blurred).toBeUndefined(); // as filmed is never called blurred
    // ben may see the edit it is made from (editor/store.ts editRole, seesEdit)
    vi.doMock("./editor/store", async (orig) => ({ ...(await orig<object>()), readEdit: () => ({ id: "e_team" }), editRole: async () => "member", seesEdit: async () => true }));
    try {
      expect((await app.request(`/assets/${id}`, { headers: { "x-as": "ben" } })).status).toBe(200);
    } finally {
      vi.doUnmock("./editor/store");
    }
    const r = await app.request(`/assets/${id}`, send("PATCH", { share: { enabled: true, download: true } }));
    expect(r.status).toBe(200);
    const token = (await json(r)).share.token;
    expect((await app.request(`/s/${token}`, { headers: { "x-as": "ben" } })).status).toBe(200);
  } finally {
    blurFaces(false);
  }
});

it("a teammate with manage: false can view a shared edit preview, but gets 404 on all 6 mutating owner routes", async () => {
  const added = await addVersion(undefined, { owner: "ana", name: "Shared.mp4", mime: "video/mp4", bytes: 1, workspace: OWN, blurred: true, draft: { edit: "e_ro", name: "v1" } }, async (dest) => writeFileSync(dest, "x"));
  const other = await cut(OWN, false);
  await reviewJobsDone();
  const id = added!.meta.id;
  await cut(OWN, false, id); // 2 versions so order/unstack have valid targets
  vi.doMock("./editor/store", async (orig) => ({ ...(await orig<object>()), readEdit: () => ({ id: "e_ro" }), editRole: async () => "member", seesEdit: async () => true }));
  try {
    expect((await app.request(`/assets/${id}`, { headers: { "x-as": "ben" } })).status).toBe(200);
    const routes: [string, string, unknown?][] = [
      ["POST", `/assets/${id}/v/1/captions`],
      ["PATCH", `/assets/${id}`, { name: "Hijacked" }],
      ["DELETE", `/assets/${id}`],
      ["POST", `/assets/${id}/stack`, { from: other }],
      ["POST", `/assets/${id}/order`, { order: [2, 1] }],
      ["POST", `/assets/${id}/unstack`, { n: 2 }],
    ];
    for (const [method, url, body] of routes) {
      const r = await app.request(url, body ? send(method, body, "ben") : { method, headers: { "x-as": "ben" } });
      expect([method, url, r.status]).toEqual([method, url, 404]);
    }
    expect((await asset(id)).name).toBe("Cut"); // untouched and still live
  } finally {
    vi.doUnmock("./editor/store");
  }
});

it("a shared project link (GET /p/:token) shows all videos in the project even when Blur faces is on", async () => {
  const blurredId = await cut(STORE, false);
  const unblurredId = await cut(STORE, true);
  const project = await json(app.request("/projects", { ...send("POST", { name: "Mixed shoot" }), headers: { "content-type": "application/json", "x-ct-workspace": STORE } }));
  await app.request(`/assets/${blurredId}`, send("PATCH", { projectId: project.id }));
  await app.request(`/assets/${unblurredId}`, send("PATCH", { projectId: project.id }));
  const token = (await json(app.request(`/projects/${project.id}`, send("PATCH", { share: { enabled: true } })))).share.token;
  expect((await json(app.request(`/p/${token}`, { headers: { "x-as": "ben" } }))).assets.map((a: { id: string }) => a.id).sort()).toEqual([blurredId, unblurredId].sort());
  blurFaces(true);
  try {
    const view = await json(app.request(`/p/${token}`, { headers: { "x-as": "ben" } }));
    expect(view.assets.map((a: { id: string }) => a.id).sort()).toEqual([blurredId, unblurredId].sort());
  } finally {
    blurFaces(false);
  }
});

it("mirrored Review videos mark assets.blur = 'no' when blurred/asFilmed so mayLeave passes, while pre-blur cuts stay NULL", async () => {
  const { mayLeave } = await import("./library/upload-gate");
  const preBlur = await cut(STORE, false, undefined, false);
  const blurred = await cut(STORE, false);
  const rowOf = (id: string) => libraryDb().prepare("SELECT blur, current_version_id FROM assets WHERE id = ?").get(id) as { blur: string | null; current_version_id: string };
  expect(rowOf(preBlur).blur).toBeNull();
  expect(rowOf(blurred).blur).toBe("no");
  blurFaces(true);
  try {
    expect(mayLeave("lib_store", { versionId: rowOf(preBlur).current_version_id }).ok).toBe(false);
    expect(mayLeave("lib_store", { versionId: rowOf(blurred).current_version_id }).ok).toBe(true);
  } finally {
    blurFaces(false);
  }
});
