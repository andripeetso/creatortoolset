import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, describe, expect, it } from "vitest";

// An owner's or admin's Approve puts the newest version in Finals (review.ts approval, owner 2026-11-19); a plug-in's
// guard can refuse it, and the approval stands with the reason. Finals takes 1080p or more, so this makes a real clip.

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "review-approve-finals-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "review-approve-finals-secret";
process.env.LIBRARY_DISK_RESERVE_GB = "0";
const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

const { createUser, setOff } = await import("./users");
const app = (await import("./boot")).default;
const { definePlugin, mountPlugins } = await import("./lib/plugin");
const { blobs, libraryDb } = await import("./library/db");
const { addVersion, readMeta, reviewJobsDone } = await import("./review");
afterAll(() => {
  mountPlugins(new Hono(), []);
  rmSync(dir, { recursive: true, force: true });
});

const cookies: Record<string, string> = {};
async function account(username: string, off: string[] = []) {
  setOff(createUser(username, "password1", { role: "user" }), off);
  const res = await app.request("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password: "password1" }) });
  cookies[username] = res.headers.get("set-cookie")!.split(";")[0]!;
}
const approve = async (user: string, asset: string, status: string) =>
  (await app.request(`/api/review/assets/${asset}/approval`, {
    method: "POST",
    headers: { cookie: cookies[user]!, "content-type": "application/json" },
    body: JSON.stringify({ status }),
  })).json() as Promise<{ approval: { status: string }; finals?: { pieceId: string } | { error: string } }>;
const items = (label: string) =>
  (libraryDb().prepare("SELECT COUNT(*) AS n FROM piece_items i JOIN pieces p ON p.id = i.piece_id WHERE p.label = ?").get(label) as { n: number }).n;

async function video(owner: string, name: string, next?: string): Promise<string> {
  const clip = path.join(dir, `${name}.mp4`);
  spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=1080x1920:rate=25:duration=1", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", clip]);
  const added = await addVersion(undefined, { owner, name: `${name}.mp4`, mime: "video/mp4", bytes: statSync(clip).size, ...(next ? { next } : {}) }, async (dest) => copyFileSync(clip, dest));
  const id = added!.meta.id;
  await reviewJobsDone();
  for (let i = 0; i < 200 && !(await readMeta(id))?.versions[0]?.versionId; i++) await new Promise((r) => setTimeout(r, 50));
  return id;
}

describe.skipIf(!hasFfmpeg)("Approve sends to Finals", () => {
  it("the owner's Approve puts the newest version in Finals once; Needs review sends nothing", async () => {
    await account("maker");
    const id = await video("maker", "Tiny Acrobatics story");
    const label = (await readMeta(id))!.name;
    expect(await approve("maker", id, "needs_review")).not.toHaveProperty("finals");
    expect(items(label)).toBe(0);
    const first = await approve("maker", id, "approved");
    expect(first.approval.status).toBe("approved");
    expect(first.finals).toEqual({ pieceId: expect.any(String) });
    expect(items(label)).toBe(1);
    await approve("maker", id, "approved"); // again: the library holds the version once
    expect(items(label)).toBe(1);
  });

  it("two videos in one folder go to Finals as two pieces, each named after its video", async () => {
    await account("folders");
    const send = async (url: string, method: string, body: unknown) =>
      (await (await app.request(url, { method, headers: { cookie: cookies.folders!, "content-type": "application/json" }, body: JSON.stringify(body) })).json()) as { id: string };
    const folder = await send("/api/review/projects", "POST", { name: "Tiny Acrobatics vlog" });
    const ids = [await video("folders", "Tiny Acrobatics ep 1"), await video("folders", "Tiny Acrobatics ep 2")];
    for (const id of ids) {
      await send(`/api/review/assets/${id}`, "PATCH", { projectId: folder.id });
      await approve("folders", id, "approved");
    }
    expect(items("Tiny Acrobatics vlog")).toBe(0);
    for (const id of ids) expect(items((await readMeta(id))!.name)).toBe(1);
  });

  it("an approved video downloads from Finals as a zip on a server whose library takes no uploads, its file named once", async () => {
    await account("zipper");
    const id = await video("zipper", "Tiny Acrobatics zip");
    const { pieceId } = (await approve("zipper", id, "approved")).finals as { pieceId: string };
    const lib = (libraryDb().prepare("SELECT library_id AS l FROM pieces WHERE id = ?").get(pieceId) as { l: string }).l;
    libraryDb().prepare("UPDATE libraries SET settings = json_set(settings, '$.upload', 'none', '$.finalsUpload', 'none') WHERE id = ?").run(lib);
    const res = await app.request(`/api/library/${lib}/pieces/${pieceId}/zip`, { headers: { cookie: cookies.zipper! } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    const zip = Buffer.from(await res.arrayBuffer()).toString("latin1");
    expect(zip.startsWith("PK")).toBe(true);
    expect(zip).toContain("01-Tiny_Acrobatics_zip.mp4");
    expect(zip).not.toContain(".mp4.mp4");
    // asked first by the page: what the zip would hold; once the file is gone, why there is nothing to save
    // the one file itself, saved under the name it has in Finals with its extension once
    const vid = (await readMeta(id))!.versions[0]!.versionId!;
    const named = async (name: string) => (await app.request(`/api/library/media/${vid}/source?name=${encodeURIComponent(name)}`, { headers: { cookie: cookies.zipper! } })).headers.get("content-disposition");
    expect(await named("Take A")).toContain('filename="Take A.mp4"');
    expect(await named("Take A.mp4")).toContain('filename="Take A.mp4"');
    const check = () => app.request(`/api/library/${lib}/pieces/${pieceId}/zip?check=1`, { headers: { cookie: cookies.zipper! } });
    expect(await (await check()).json()).toEqual({ files: 1, leftOut: 0 });
    const key = (libraryDb().prepare("SELECT source_key AS k FROM output_versions WHERE asset_id = ?").get(id) as { k: string }).k;
    rmSync(await blobs.localCopy(key)); // the library's own link to the file
    const gone = await check();
    expect(gone.status).toBe(409);
    expect(await gone.json()).toMatchObject({ error: "These files aren't on this server" });
  });

  it("a video's next version goes into the piece its earlier one is in, whatever the new file is called", async () => {
    await account("again");
    const id = await video("again", "Tiny Acrobatics cut v1");
    const first = (await approve("again", id, "approved")).finals as { pieceId: string };
    const clip = path.join(dir, "Tiny Acrobatics cut v1.mp4");
    await addVersion(id, { owner: "again", name: "Tiny Acrobatics cut v2.mp4", mime: "video/mp4", bytes: statSync(clip).size }, async (dest) => copyFileSync(clip, dest));
    await reviewJobsDone();
    for (let i = 0; i < 200 && !(await readMeta(id))?.versions[1]?.versionId; i++) await new Promise((r) => setTimeout(r, 50));
    const second = (await approve("again", id, "approved")).finals as { pieceId: string };
    expect(second.pieceId).toBe(first.pieceId);
    expect((libraryDb().prepare("SELECT COUNT(*) AS n FROM piece_items WHERE piece_id = ?").get(first.pieceId) as { n: number }).n).toBe(2);
  });

  it("a video whose piece left Finals gets one new piece there, however often it is approved again", async () => {
    await account("mover");
    const id = await video("mover", "Tiny Acrobatics moved");
    const first = (await approve("mover", id, "approved")).finals as { pieceId: string };
    const lib = (libraryDb().prepare("SELECT library_id AS l FROM pieces WHERE id = ?").get(first.pieceId) as { l: string }).l;
    const moved = await app.request(`/api/library/${lib}/pieces/${first.pieceId}`, { method: "PATCH", headers: { cookie: cookies.mover!, "content-type": "application/json" }, body: JSON.stringify({ collectionId: null }) });
    expect(moved.status).toBe(200);
    const again = [];
    for (let i = 0; i < 3; i++) again.push(((await approve("mover", id, "approved")).finals as { pieceId: string }).pieceId);
    expect(new Set(again).size).toBe(1);
    expect(again[0]).not.toBe(first.pieceId);
  });

  it("a guard's refusal comes back with the approval, which stands; the guard sees the version", async () => {
    await account("held");
    const id = await video("held", "Tiny Acrobatics held");
    const versionId = (await readMeta(id))!.versions[0]!.versionId;
    const seen: unknown[] = [];
    mountPlugins(new Hono(), [definePlugin({ id: "tiny-guard", finals: { beforeAdd: (_i, s) => (seen.push(s), "Blur it first") } })]);
    const out = await approve("held", id, "approved");
    mountPlugins(new Hono(), []);
    expect(out.approval.status).toBe("approved");
    expect(out.finals).toEqual({ error: "Blur it first" });
    expect(seen).toEqual([{ versionId }]);
    expect(items((await readMeta(id))!.name)).toBe(0);
  });

  it("an owner with the Media Library off approves with no Finals answer (no error)", async () => {
    await account("nolib");
    const id = await video("nolib", "Tiny Acrobatics no library");
    const { findUser } = await import("./users");
    setOff(findUser("nolib")!, ["media"]);
    const out = await approve("nolib", id, "approved");
    expect(out.approval.status).toBe("approved");
    expect(out).not.toHaveProperty("finals");
  });

  it("a reviewer's Approve on a share link and a pass cut's Approve (it starts the next pass) send nothing", async () => {
    await account("sharer");
    const id = await video("sharer", "Tiny Acrobatics shared");
    const shared = (await (await app.request(`/api/review/assets/${id}`, {
      method: "PATCH", headers: { cookie: cookies.sharer!, "content-type": "application/json" }, body: JSON.stringify({ share: { enabled: true } }),
    })).json()) as { share: { token: string } };
    const guest = (await (await app.request(`/api/review/s/${shared.share.token}/approval`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "approved", author: "Tiny client" }),
    })).json()) as { approval: { status: string }; finals?: unknown };
    expect(guest.approval.status).toBe("approved");
    expect(guest).not.toHaveProperty("finals");
    expect(items((await readMeta(id))!.name)).toBe(0);

    const pass = await video("sharer", "Tiny Acrobatics pass", "B-roll");
    const out = await approve("sharer", pass, "approved");
    expect(out.approval.status).toBe("approved");
    expect(out).not.toHaveProperty("finals");
    expect(items((await readMeta(pass))!.name)).toBe(0);
  });
});
