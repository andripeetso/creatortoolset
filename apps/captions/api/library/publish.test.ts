import { readdirSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Piece } from "../../contracts/library";
import type { PublishView } from "../../contracts/publish";
import type { ReviewData, ReviewProgress } from "../../contracts/finals-review";
import type { BatchPlan, BatchResult, SocialHome, TrialRanking } from "../../contracts/social";

const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "publish-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "publish-secret";
process.env.LIBRARY_DISK_RESERVE_GB = "0";

const { createUser, newApiKey } = await import("../users");
const app = (await import("../boot")).default;
const { blobs, libraryDb } = await import("./db");
const { indexAsset } = await import("./query");
const { addToFinals } = await import("./finals");
const { settleStoppedPublishes } = await import("./publish");
const { dispatchDue, checkReplies } = await import("./social");
const { saveAccounts, patchAccount, removeAccount } = await import("../lib/connectors/store");
const { checkLinkedPages } = await import("../lib/connectors/linked-page");
const { PACE } = await import("../lib/connectors/publish");
const { currentSeq } = await import("../lib/sync");
PACE.pollMs = 1;

const auth = { authorization: `Bearer ${newApiKey(createUser("ana", "password1"), "full")}`, "content-type": "application/json" };
const nico = { authorization: `Bearer ${newApiKey(createUser("nico", "password1"), "full")}`, "content-type": "application/json" };
const call = (route: string, body?: unknown, headers = auth) => app.request(route, { headers, ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }) });

saveAccounts("ana", [
  { platform: "instagram", platformId: "ig1", handle: "tinyacrobatics", via: "login", token: "page-token", instagramPublishing: { token: "user-grant" }, publishingPermission: "granted" },
  { platform: "facebook", platformId: "pg1", handle: "tinypage", via: "login", token: "page-token" },
  { platform: "tiktok", platformId: "tt1", handle: "tinytok", via: "login", token: "t" },
]);

const LIB = ((await (await call("/api/library")).json()) as { libraries: { id: string }[] }).libraries[0]!.id;
let made = 0;
/** A finished video in Finals, its file on this server. */
async function final() {
  const id = `fin-${++made}`;
  const file = path.join(dir, `${id}.mp4`);
  writeFileSync(file, "tiny video");
  await blobs.put(`library/${id}/source`, file);
  const d = libraryDb();
  d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at, filed_roll) VALUES (?, ?, 'video', ?, ?, 'ana', 1, 'none')").run(id, LIB, id, `${id}-v1`);
  d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, mime, state, created_by, created_at) VALUES (?, ?, 1, ?, 10, ?, 'video/mp4', 'ready', 'ana', 1)").run(`${id}-v1`, id, `library/${id}/source`, id);
  indexAsset(d, id);
  const out = await addToFinals({ owner: "ana", libraryId: LIB, label: id, item: "V1", kind: "review", width: 1080, height: 1920 }, { versionId: `${id}-v1` });
  if (!out.ok) throw new Error(out.error);
  const at = `/api/library/${LIB}/pieces/${out.pieceId}`;
  const piece = (await (await call(at)).json()) as Piece;
  return { at, piece, send: (body: unknown, headers = auth) => call(`${at}/items/${piece.items[0]!.id}/publish`, body, headers) };
}
const settled = async (at: string) => {
  await vi.waitFor(async () => expect(((await (await call(`${at}/publish`)).json()) as PublishView).publications.map((p) => p.state)).not.toContain("running"));
  return ((await (await call(`${at}/publish`)).json()) as PublishView).publications;
};

/** Meta, answered from here: every request is kept, and `say` overrides one answer. */
function meta(say: (url: string, body: Record<string, unknown>) => unknown = () => undefined) {
  const seen: { url: string; body: Record<string, unknown>; bytes?: string; auth: string | null }[] = [];
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (!/^https:\/\/(graph|rupload)\.facebook\.com\//.test(url)) throw new Error(`Unexpected request: ${url}`);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    seen.push({ url, body, auth: new Headers(init?.headers).get("authorization"), ...(init?.body instanceof Blob ? { bytes: await init.body.text() } : {}) });
    const own = say(url, body);
    if (own instanceof Error) throw own;
    if (own) return Response.json(own, { status: (own as { error?: unknown }).error ? 400 : 200 });
    if (url.includes("rupload")) return Response.json({ success: true });
    if (url.endsWith("/ig1/media")) return Response.json({ id: "box1", uri: "https://rupload.facebook.com/ig-api-upload/v27.0/box1" });
    if (url.includes("/box1?")) return Response.json({ status_code: "FINISHED" });
    if (url.endsWith("/media_publish")) return Response.json({ id: "post1" });
    if (url.includes("/post1?")) return Response.json({ permalink: "https://www.instagram.com/reel/TINY1/" });
    if (body.upload_phase === "start") return Response.json({ video_id: "vid1", upload_url: "https://rupload.facebook.com/video-upload/v27.0/vid1" });
    if (url.includes("/vid1?")) return Response.json({ status: { video_status: "ready", publishing_phase: { status: "complete" } } });
    return Response.json({ success: true });
  });
  return seen;
}
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.PUBLIC_ORIGIN;
});

it("dispatches a scheduled Short once to the selected channel, with fresh Google access and its own caption", async () => {
  const f = await final();
  const account = "youtube:UC1";
  const { id: itemId, versionId } = f.piece.items[0]!;
  const plan = { itemId, versionId, at: Date.now() + 60_000, account, caption: "First roll\nA short practice" };
  const schedule = () => call("/api/library/social/schedule", { plans: [plan] });
  const probe = (rotation: number, duration: number) =>
    libraryDb().prepare("UPDATE asset_versions SET probe=? WHERE id=?").run(JSON.stringify({ width: 1920, height: 1080, rotation, duration }), versionId!);
  saveAccounts("ana", [{ platform: "youtube", platformId: "UC1", handle: "tiny", via: "login", token: "old", refresh: "renew", expiresAt: 1, issuer: "service" }]);
  vi.stubEnv("PLATFORM_SIGNIN_ORIGIN", "https://svc.test");
  const calls: string[] = [];
  const location = "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=test";
  const uploads: { title: string; description: string }[] = [];
  const files: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push(url);
    if (url === "https://svc.test/api/platform-signin/refresh") return Response.json({ access_token: "renewed" });
    if (new Headers(init.headers).get("Authorization") !== "Bearer renewed") throw new Error("Wrong token");
    if (url.includes("/channels?")) return Response.json({ items: [{ id: "UC1" }] });
    if (init.method === "POST" && url.includes("uploadType=resumable")) {
      const body = JSON.parse(String(init.body));
      if (body.status.privacyStatus !== "public") throw new Error("Wrong privacy");
      uploads.push(body.snippet);
      return new Response(null, { headers: { location } });
    }
    if (init.method !== "PUT" || url !== location) throw new Error("Unexpected upload");
    files.push(await (init.body as Blob).text());
    return Response.json({ id: "short1", status: { privacyStatus: "public" } });
  });
  try {
    probe(90, 180);
    expect((await schedule()).status).toBe(400); // Legacy analytics-only sign-in.
    patchAccount("ana", account, { publishingPermission: "granted" });
    expect((await f.send({ accounts: [account], trial: "manual" })).status).toBe(400);
    expect((await call("/api/library/social/posts?account=" + account)).status).toBe(400);
    probe(0, 30);
    expect((await schedule()).status).toBe(400);
    probe(90, 181);
    expect((await f.send({ accounts: [account] })).status).toBe(400);
    probe(90, 180);
    expect((await f.send({ accounts: [account], destinations: { [account]: { caption: "", reviewedTitle: "Wrong title" } } })).status).toBe(400);
    expect((await call("/api/library/social/schedule", { plans: [{ ...plan, reviewedTitle: "Old title" }] })).status).toBe(400);
    expect((await schedule()).status).toBe(200);
    expect(calls).toEqual([]);
    await dispatchDue(plan.at);
    await dispatchDue(plan.at);
    expect(await settled(f.at)).toMatchObject([{ state: "done", platform: "youtube", url: "https://www.youtube.com/shorts/short1" }]);
    expect(uploads).toEqual([{ title: "First roll", description: plan.caption }]);
    expect(files).toEqual(["tiny video"]);
    const blank = await final();
    const cut = blank.piece.items[0]!;
    libraryDb().prepare("UPDATE piece_items SET label=NULL WHERE id=?").run(cut.id);
    libraryDb().prepare("UPDATE asset_versions SET probe=(SELECT probe FROM asset_versions WHERE id=?) WHERE id=?").run(versionId!, cut.versionId!);
    expect((await blank.send({ accounts: [account], destinations: { [account]: { caption: "", reviewedTitle: "Video" } } })).status).toBe(202);
    await settled(blank.at);
    expect(uploads[1]).toEqual({ title: "Video", description: "" });
  } finally {
    vi.unstubAllEnvs();
    removeAccount("ana", account);
  }
});

describe("publishing a Finals video", () => {
  it("uses a verified linked Page token for Facebook, and stops if the source login goes away", async () => {
    const f = await final();
    meta((url) => {
      if (url.includes("/me/permissions")) return { data: ["pages_show_list", "pages_read_engagement", "pages_manage_posts"].map((permission) => ({ permission, status: "granted" })) };
      if (url.includes("/me/accounts")) return { data: [{ id: "pg1", tasks: ["CREATE_CONTENT"], access_token: "linked-page-token", instagram_business_account: { id: "ig1" } }] };
    });
    await checkLinkedPages("ana");
    try {
      // A background refresh while Meta takes the upload must not switch credentials before the final request.
      let refresh: Promise<void> | undefined;
      const seen = meta((url) => {
        if (url.includes("/me/permissions")) return new Error("Timeout");
        if (url.includes("rupload")) refresh = checkLinkedPages("ana");
      });
      const res = await f.send({ accounts: ["facebook:pg1"] });
      const view = await res.json() as PublishView;
      expect(view.accounts.find((a) => a.platform === "facebook")?.publishingPermission).toBe("granted");
      expect(JSON.stringify(view)).not.toContain("linked-page-token");
      expect(await settled(f.at)).toMatchObject([{ state: "done" }]);
      expect(refresh).toBeDefined();
      await refresh;
      expect(seen.find((s) => s.body.upload_phase === "finish")?.auth).toBe("OAuth linked-page-token");
      const scheduled = await final();
      const { id: itemId, versionId } = scheduled.piece.items[0]!;
      const calendar = (await (await call("/api/library/social")).json()) as SocialHome;
      expect(calendar.accounts.find((a) => a.platform === "facebook")).toMatchObject({ publishingPermission: "granted", publishingCheckFailed: true });
      const at = Date.now() + 60_000;
      const plans = [{ itemId, versionId, at, account: "facebook:pg1", caption: "On the calendar" }];
      expect((await call("/api/library/social/schedule", { plans })).status).toBe(200);
      await dispatchDue(at);
      expect(await settled(scheduled.at)).toMatchObject([{ state: "done" }]);
      expect(seen.filter((s) => s.body.upload_phase === "finish").map((s) => s.auth)).toEqual(["OAuth linked-page-token", "OAuth linked-page-token"]);
      const another = await final();
      const second = meta((url) => {
        if (url.includes("rupload")) patchAccount("ana", "instagram:ig1", { instagramPublishing: undefined });
      });
      await another.send({ accounts: ["facebook:pg1"] });
      expect(await settled(another.at)).toMatchObject([{ state: "failed", error: expect.stringContaining("changed") }]);
      expect(second.some((s) => s.body.upload_phase === "finish")).toBe(false);
    } finally {
      patchAccount("ana", "instagram:ig1", { instagramPublishing: { token: "user-grant" } });
    }
  });

  it("uploads the file to Instagram and the Page, and leaves both links on the version", async () => {
    const f = await final();
    const seen = meta();
    const res = await f.send({ accounts: ["instagram:ig1", "facebook:pg1"], caption: "Roll slowly" });
    expect(res.status).toBe(202);
    expect(await res.text()).not.toMatch(/page-token|user-grant/);
    expect((await settled(f.at)).map((p) => [p.platform, p.state, p.url]).sort()).toEqual([
      ["facebook", "done", "https://www.facebook.com/reel/vid1"],
      ["instagram", "done", "https://www.instagram.com/reel/TINY1/"],
    ]);
    expect(seen.filter((s) => s.bytes).map((s) => s.bytes)).toEqual(["tiny video", "tiny video"]);
    expect(seen.find((s) => s.url.endsWith("/ig1/media_publish"))?.auth).toBe("OAuth user-grant");
    expect(seen.find((s) => s.body.upload_phase === "finish")?.auth).toBe("OAuth page-token");
    expect(seen.find((s) => s.url.endsWith("/ig1/media"))!.body).toEqual({ media_type: "REELS", caption: "Roll slowly", share_to_feed: true, upload_type: "resumable" });
    expect(((await (await call(f.at)).json()) as Piece).items[0]!.postings.map((p) => p.platform).sort()).toEqual(["facebook", "instagram"]);
  });

  it("makes a trial reel from an address only Instagram has, and closes it afterwards", async () => {
    process.env.PUBLIC_ORIGIN = "https://studio.example.com";
    const f = await final();
    let fetched = "";
    const real = async (url: string) => {
      const response = await app.request(new URL(url).pathname);
      expect(response.headers.get("cache-control")).toContain("no-store");
      return response.text();
    };
    let address = "";
    const seen = meta((url, body) => {
      if (url.endsWith("/ig1/media")) {
        address = String(body.video_url);
        void real(address).then((t) => (fetched = t));
      }
      return url.includes("/box1?") && !fetched ? { status_code: "IN_PROGRESS" } : undefined;
    });
    await f.send({ accounts: ["instagram:ig1"], trial: "manual" });
    expect(await settled(f.at)).toMatchObject([{ state: "done", trial: "manual" }]);
    expect(fetched).toBe("tiny video");
    expect(seen[0]!.body).toMatchObject({ trial_params: { graduation_strategy: "MANUAL" } });
    expect(seen[0]!.body).not.toHaveProperty("share_to_feed");
    expect((await app.request(new URL(address).pathname)).status).toBe(404);
  });

  it("never sends a trial as a file upload, where Instagram might post it to everyone", async () => {
    const f = await final();
    const seen = meta();
    const result = await f.send({ accounts: ["instagram:ig1"], trial: "auto" });
    expect(result.status).toBe(409);
    expect(await result.text()).toContain("public https address");
    expect(await settled(f.at)).toEqual([]);
    expect(seen).toEqual([]);
  });

  it("says when the sign-in may not publish, and posts nothing", async () => {
    const f = await final();
    meta((url) => (url.endsWith("/ig1/media") ? { error: { code: 10, message: "Application does not have permission" } } : undefined));
    await f.send({ accounts: ["instagram:ig1"] });
    expect(await settled(f.at)).toMatchObject([{ state: "failed", error: expect.stringContaining("doesn't allow publishing") }]);
    expect(((await (await call(f.at)).json()) as Piece).items[0]!.postings).toEqual([]);
  });

  it("counts a post as made when only Instagram's answer was lost", async () => {
    const f = await final();
    let sent = false;
    meta((url) => {
      if (url.endsWith("/media_publish")) return (sent = true), new Error("timeout");
      return sent && url.includes("/box1?") ? { status_code: "PUBLISHED" } : undefined;
    });
    await f.send({ accounts: ["instagram:ig1"] });
    expect(await settled(f.at)).toMatchObject([{ state: "done" }]);
    meta();
    await f.send({ accounts: ["instagram:ig1"] });
    await settled(f.at);
    // A later Reel with a link must not take the place of the first Reel without one.
    expect(((await (await call(f.at)).json()) as Piece).items[0]!.postings).toHaveLength(2);
  });

  it("doesn't count a ready container as published or send twice when the final reply has no id", async () => {
    const f = await final();
    const seen = meta((url) => url.endsWith("/media_publish") ? {} : undefined);
    await f.send({ accounts: ["instagram:ig1"] });
    expect(await settled(f.at)).toMatchObject([{ state: "unconfirmed", error: expect.stringContaining("Check the account") }]);
    expect(seen.filter((s) => s.url.endsWith("/media_publish"))).toHaveLength(1);
    expect(((await (await call(f.at)).json()) as Piece).items[0]!.postings).toHaveLength(0);
  });

  it("keeps a confirmed post and tells the creator if Instagram left off its caption", async () => {
    const f = await final();
    meta((url) => url.endsWith("/media_publish") ? { id: "post1", config_issue: "CAPTION_NOT_ATTACHED" } : undefined);
    await f.send({ accounts: ["instagram:ig1"], caption: "Roll slowly" });
    expect(await settled(f.at)).toMatchObject([{ state: "done", warning: expect.stringContaining("without its caption") }]);
    expect(((await (await call(f.at)).json()) as Piece).items[0]!.postings).toHaveLength(1);
  });

  it("checks the original Facebook video after a timeout and never treats a draft as public", async () => {
    const f = await final();
    const seen = meta((_, body) => body.upload_phase === "finish" ? new Error("timeout") : undefined);
    await f.send({ accounts: ["facebook:pg1"] });
    expect(await settled(f.at)).toMatchObject([{ state: "done" }]);
    expect(seen.filter((s) => s.body.upload_phase === "finish")).toHaveLength(1);
    const other = await final();
    meta((url) => url.includes("/vid1?") ? { status: { publishing_phase: { status: "completed", publish_status: "draft" } } } : undefined);
    await other.send({ accounts: ["facebook:pg1"] });
    expect(await settled(other.at)).toMatchObject([{ state: "unconfirmed" }]);
    expect(((await (await call(other.at)).json()) as Piece).items[0]!.postings).toHaveLength(0);
  });

  it("stops on an explicit upload failure and removes access details from errors", async () => {
    const f = await final();
    const seen = meta((url) => url.includes("rupload") ? { success: false } : undefined);
    await f.send({ accounts: ["facebook:pg1"] });
    expect(await settled(f.at)).toMatchObject([{ state: "failed" }]);
    expect(seen.some((s) => s.body.upload_phase === "finish")).toBe(false);
    process.env.PUBLIC_ORIGIN = "https://studio.example.com";
    meta((url, body) => url.endsWith("/media") ? { error: { message: "bad " + body.video_url + " page-token user-grant" } } : undefined);
    await f.send({ accounts: ["instagram:ig1"] });
    const error = (await settled(f.at))[0]!.error;
    expect(error).toContain("bad");
    expect(error).not.toMatch(/\/publish|page-token|user-grant/);
  });

  it("rejects stale previews and stops if the piece is trashed during processing", async () => {
    const f = await final();
    const seen = meta((url) => {
      if (url.includes("/box1?")) libraryDb().prepare("UPDATE pieces SET trashed_at=1 WHERE id=?").run(f.piece.id);
    });
    const accounts = ["instagram:ig1"];
    expect((await f.send({ accounts, versionId: "old-file" })).status).toBe(409);
    expect(seen).toHaveLength(0);
    await f.send({ accounts, versionId: f.piece.items[0]!.versionId });
    expect(await settled(f.at)).toMatchObject([{ state: "failed", error: expect.stringContaining("changed") }]);
    expect(seen.some((s) => s.url.endsWith("/media_publish"))).toBe(false);
    expect((await f.send({ accounts })).status).toBe(409);
  });

  it("checks that the Page is still connected immediately before publishing", async () => {
    const f = await final();
    const seen = meta((url) => {
      if (url.includes("rupload")) patchAccount("ana", "facebook:pg1", { loginStatus: "needs_reconnect" });
    });
    try {
      await f.send({ accounts: ["facebook:pg1"] });
      expect(await settled(f.at)).toMatchObject([{ state: "failed", error: expect.stringContaining("changed") }]);
      expect(seen.some((s) => s.body.upload_phase === "finish")).toBe(false);
    } finally {
      patchAccount("ana", "facebook:pg1", { loginStatus: undefined });
    }
  });

  it("refuses a second press while one runs, other people's pieces, and trials on Facebook", async () => {
    const f = await final();
    let ready = false;
    meta((url) => (url.includes("/box1?") && !ready ? { status_code: "IN_PROGRESS" } : undefined));
    const both = await Promise.all([f.send({ accounts: ["instagram:ig1"] }), f.send({ accounts: ["instagram:ig1"] })]);
    expect(both.map((r) => r.status).sort()).toEqual([202, 409]);
    ready = true;
    await settled(f.at);
    expect((await f.send({ accounts: ["instagram:ig1"] }, nico)).status).toBe(404);
    expect((await f.send({ accounts: ["facebook:pg1"], trial: "auto" })).status).toBe(400);
    expect((await f.send({ accounts: ["tiktok:tt1"] })).status).toBe(400);
  });

  it("ends what a restart cut off without sending it again", async () => {
    const f = await final();
    const add = libraryDb().prepare("INSERT INTO publications (id, piece_item_id, account, platform, handle, state, posting, created_by, created_at) VALUES (?, ?, 'instagram:ig1', 'instagram', 'tinyacrobatics', 'running', ?, 'ana', ?)");
    add.run("pub_x", f.piece.items[0]!.id, 1, 5);
    add.run("pub_y", f.piece.items[0]!.id, 0, 4);
    const seen = meta();
    settleStoppedPublishes(6);
    expect(await settled(f.at)).toMatchObject([{ state: "unconfirmed", error: expect.stringContaining("Check the account") }, { state: "failed" }]);
    expect(seen).toEqual([]);
  });

  it("shows expired and missing permissions and sends neither destination a partial post", async () => {
    const f = await final();
    const seen = meta();
    patchAccount("ana", "instagram:ig1", { instagramPublishing: { token: "old", expiresAt: 1 } });
    patchAccount("ana", "facebook:pg1", { publishingPermission: "missing" });
    try {
      const view = (await (await call(f.at + "/publish")).json()) as PublishView;
      expect(view.accounts.map((a) => a.publishingPermission).sort()).toEqual(["expired", "missing"]);
      expect(await (await f.send({ accounts: ["instagram:ig1"] })).text()).toContain("expired");
      expect(await (await f.send({ accounts: ["facebook:pg1", "instagram:ig1"] })).text()).toContain("missing");
      expect(seen).toHaveLength(0);
    } finally {
      patchAccount("ana", "instagram:ig1", { instagramPublishing: { token: "user-grant" } });
      patchAccount("ana", "facebook:pg1", { publishingPermission: undefined });
    }
  });

  it("works from a chat: lists the accounts, then publishes by handle", async () => {
    const f = await final();
    meta();
    const tool = async (args: unknown) => {
      const r = (await (await call("/api/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "finals_publish", arguments: args } })).json()) as { result: { content: { text: string }[]; isError?: boolean } };
      return { error: !!r.result.isError, text: r.result.content[0]!.text };
    };
    const listed = await tool({ piece: f.piece.id });
    expect(listed.text).not.toMatch(/user-grant|page-token/);
    expect(JSON.parse(listed.text).accounts).toMatchObject([{ handle: "tinyacrobatics", publishing_permission: "granted" }, { handle: "tinypage", publishing_permission: "unknown" }]);
    expect((await tool({ piece: f.piece.id, accounts: ["@nobody"] })).error).toBe(true);
    expect((await tool({ piece: f.piece.id, accounts: ["@tinyacrobatics"], caption: "Hi" })).error).toBe(false);
    expect(await settled(f.at)).toMatchObject([{ state: "done", handle: "tinyacrobatics" }]);
    patchAccount("ana", "facebook:pg1", { handle: "tinyacrobatics" });
    process.env.PUBLIC_ORIGIN = "https://studio.example.com";
    try {
      const args = { piece: f.piece.id, accounts: ["@tinyacrobatics"] };
      expect((await tool(args)).error).toBe(true);
      expect((await tool({ ...args, trial: "manual" })).error).toBe(false);
      expect((await settled(f.at))[0]).toMatchObject({ platform: "instagram", state: "done", trial: "manual" });
      const destinations = [{ account: "instagram:ig1", caption: "Trial text", trial: "manual" }, { account: "facebook:pg1", caption: "Page text" }];
      expect((await tool({ ...args, destinations })).error).toBe(true);
      expect((await tool({ piece: f.piece.id, destinations })).error).toBe(false);
      const both = await settled(f.at);
      expect(both.slice(0, 2)).toMatchObject([
        { platform: "facebook", state: "done", caption: "Page text" },
        { platform: "instagram", state: "done", caption: "Trial text", trial: "manual" },
      ]);
    } finally {
      patchAccount("ana", "facebook:pg1", { handle: "tinypage" });
    }
  });
});

describe("batch review", () => {
  const endpoint = "/api/library/social/batch";
  const reviewData = "/api/library/social/review-data";
  const plan = ({ piece }: Awaited<ReturnType<typeof final>>): BatchPlan => ({
    pieceId: piece.id, itemId: piece.items[0]!.id, versionId: piece.items[0]!.versionId!,
    account: "instagram:ig1", handle: "tinyacrobatics", caption: piece.label, at: 0,
  });
  const batch = async (plans: unknown[], confirm?: boolean, headers = auth) => {
    const response = await call(endpoint, { plans, confirm }, headers);
    expect(response.status).toBe(200);
    return ((await response.json()) as BatchResult).results;
  };

  it("checks each original once for thirty videos going to two destinations", async () => {
    const seen = meta();
    const plans: BatchPlan[] = [];
    for (let i = 0; i < 30; i++) {
      const ig = plan(await final());
      plans.push(ig, { ...ig, account: "facebook:pg1", handle: "tinypage" });
    }
    const locate = vi.spyOn(blobs, "locate");
    try {
      expect(await batch(plans)).toEqual(plans.map(() => ({})));
      expect(locate).toHaveBeenCalledTimes(30);
      expect(seen).toHaveLength(0);
    } finally {
      locate.mockRestore();
    }
  });

  it("reads only the selected pieces and alternate cuts, then only requested delivery results", async () => {
    meta();
    const first = await final();
    const second = await final();
    const other = await final();
    const main = plan(first);
    const alternate = plan(second);
    const elsewhere = { ...plan(other), at: Date.now() + 3600000 };
    libraryDb().prepare("UPDATE piece_items SET piece_id=?,position=2 WHERE id=?").run(main.pieceId, alternate.itemId);
    const accepted = await batch([main, elsewhere], true);
    await settled(first.at);
    const before = currentSeq();
    const { registerLibrarySlot, resetLibrarySlots } = await import("./sources");
    const checked = new Set<string>();
    registerLibrarySlot("test", { policies: [{ sourceId: "library", canSee: (_v, r) => {
      checked.add(r.versionId!);
      return true;
    } }] });
    try {
      const data = await (await call(reviewData, { pieces: [main.pieceId] })).json() as ReviewData;
      expect(data.videos.map((v) => v.itemId)).toEqual([main.itemId, alternate.itemId]);
      expect(checked).toEqual(new Set([main.versionId, alternate.versionId]));
      expect(data.posts).toMatchObject([{ id: accepted[0].id, state: "done" }]);
      expect(data.posts[0]).not.toHaveProperty("caption");
      expect(data.slots).toContainEqual({ account: elsewhere.account, at: elsewhere.at });
      libraryDb().prepare("INSERT INTO piece_items (id,piece_id,version_id,label,position) VALUES (?,?,?,?,?)")
        .run("same-file", elsewhere.pieceId, main.versionId, "Another opening", 2);
      const otherPiece = await (await call(reviewData, { pieces: [elsewhere.pieceId] })).json() as ReviewData;
      expect(otherPiece.posts.map((p) => p.id)).toContain(accepted[0].id);
      checked.clear();
      const progress = await (await call(reviewData, { posts: [accepted[1].id] })).json() as ReviewProgress;
      expect(progress.posts).toMatchObject([{ id: accepted[1].id, state: "scheduled" }]);
      expect(progress).not.toHaveProperty("videos");
      expect(checked.size).toBe(0);
      expect(await (await call(reviewData, { posts: accepted.map((p) => p.id) }, nico)).json()).toMatchObject({ posts: [] });
      expect(await (await call(reviewData, { pieces: [main.pieceId] }, nico)).json()).toMatchObject({ videos: [], posts: [] });
      expect((await call(reviewData, {})).status).toBe(400);
      expect(currentSeq()).toBe(before);
    } finally {
      resetLibrarySlots();
      const scheduled = (await (await call(other.at + "/publish")).json() as PublishView).scheduled![0]!;
      expect((await call("/api/library/social/cancel", { id: scheduled.id, revision: scheduled.revision })).status).toBe(200);
    }
  });

  it("checks without sending, then accepts the whole mixed plan only once across two confirmations", async () => {
    process.env.PUBLIC_ORIGIN = "https://studio.example.com";
    const seen = meta();
    const f = await final();
    const now: BatchPlan = { ...plan(f), trial: "manual" };
    const later = { ...plan(f), account: "facebook:pg1", handle: "tinypage", at: Date.now() + 60_000, caption: "Page caption" };
    const plans = [now, later];
    const before = currentSeq();
    expect(await batch(plans)).toEqual([{}, {}]);
    expect(currentSeq()).toBe(before);
    expect((await call(endpoint, { plans, confirm: "true" })).status).toBe(400);
    expect(await (await call(f.at + "/publish")).json()).toMatchObject({ publications: [], scheduled: [] });
    expect(seen).toHaveLength(0);

    const replies = await Promise.all([batch(plans, true), batch(plans, true)]);
    expect(currentSeq()).toBeGreaterThan(before);
    const accepted = replies.find(([p]) => p.id)!;
    expect(accepted).toEqual([{ id: expect.any(String) }, { id: expect.any(String) }]);
    expect(replies.find(([p]) => p.error)).toEqual([{ error: expect.any(String) }, { error: expect.stringContaining("scheduled") }]);
    expect(await settled(f.at)).toMatchObject([{ id: accepted[0].id, state: "done", trial: "manual" }]);
    expect(await batch(plans, true)).toMatchObject([{ error: expect.stringContaining("published") }, { error: expect.stringContaining("scheduled") }]);
    const other = plan(await final());
    expect(await batch([{ ...later, versionId: other.versionId, pieceId: other.pieceId, itemId: other.itemId }]))
      .toEqual([{ error: expect.stringContaining("at this time") }]);
    await dispatchDue(later.at);
    expect(await settled(f.at)).toMatchObject([{ id: accepted[1].id, state: "done", caption: later.caption }, { id: accepted[0].id }]);
    expect(seen.filter((req) => req.url.endsWith("/media_publish"))).toHaveLength(1);
    expect(seen.filter((req) => req.body.upload_phase === "finish")).toHaveLength(1);
  });

  it("reports problems per destination and rechecks the exact cut, file and account before sending anything", async () => {
    const seen = meta();
    const f = await final();
    const p = plan(f);
    const other = plan(await final());
    const at = Date.now() + 60_000;
    const slots = [{ ...p, at }, { ...other, at }];
    expect((await batch(slots)).every((r) => r.error?.includes("same time"))).toBe(true);
    expect((await batch([p, { ...p, at }])).every((r) => r.error?.includes("twice"))).toBe(true);
    expect(await batch([p], true, nico)).toEqual([{ error: expect.any(String) }]);
    expect(await batch([p, other])).toEqual([{}, {}]);
    libraryDb().prepare("UPDATE asset_versions SET source_key='absent' WHERE id=?").run(other.versionId);
    const errors = await batch([
      p, other, { ...p, versionId: "outdated" }, { ...p, pieceId: "moved" }, { ...p, handle: "changed" },
      { ...p, trial: "manual" }, { ...p, at: -1 }, { ...p, caption: "x".repeat(2201) }, null,
    ], true);
    expect(errors[0]).toEqual({});
    expect(errors.slice(1).every((r) => !!r.error && !r.id)).toBe(true);
    expect(await (await call(f.at + "/publish")).json()).toMatchObject({ publications: [], scheduled: [] });
    expect(seen).toHaveLength(0);
  });

  it("keeps ambiguous posts out of the batch and does not block a different destination", async () => {
    const f = await final();
    const seen = meta((url) => url.endsWith("/media_publish") ? {} : undefined);
    const ig = plan(f);
    const fb = { ...ig, account: "facebook:pg1", handle: "tinypage" };
    await batch([ig], true);
    expect(await settled(f.at)).toMatchObject([{ state: "unconfirmed" }]);
    expect(await batch([ig, fb], true)).toEqual([{ error: expect.stringContaining("may already be live") }, {}]);
    expect(await batch([fb], true)).toEqual([{ id: expect.any(String) }]);
    expect(await settled(f.at)).toMatchObject([{ state: "done" }, { state: "unconfirmed" }]);
    expect(seen.filter((req) => req.url.endsWith("/media_publish"))).toHaveLength(1);
  });

  it("rolls back prior reservations and starts no upload on a database error", async () => {
    const seen = meta();
    const f = await final();
    const plans = [plan(f), { ...plan(await final()), at: Date.now() + 60_000 }];
    libraryDb().exec("CREATE TEMP TRIGGER reject_schedule BEFORE INSERT ON social_schedule BEGIN SELECT RAISE(ABORT,'test'); END");
    try {
      expect((await call(endpoint, { plans, confirm: true })).status).toBe(500);
      expect(await (await call(f.at + "/publish")).json()).toMatchObject({ publications: [], scheduled: [] });
      expect(seen).toHaveLength(0);
    } finally {
      libraryDb().exec("DROP TRIGGER reject_schedule");
    }
  });
});

describe("social calendar", () => {
  const root = "/api/library/social";
  const home = async () => (await (await call(root)).json()) as SocialHome;
  const account = "instagram:ig1";
  it("saves scoped weekly openings without letting stale edits overwrite them", async () => {
    const times = { account, timezone: "UTC", slots: [{ weekday: 2, time: "18:20" }], revision: "" };
    const save = (changes = {}) => call(root + "/times", { ...times, ...changes });
    expect((await save({ timezone: "bad/time" })).status).toBe(400);
    expect((await save({ slots: times.slots.concat(times.slots) })).status).toBe(400);
    const { revision } = (await (await save()).json()) as { revision: string };
    expect((await save()).status).toBe(409);
    expect((await home()).schedules).toContainEqual({ ...times, revision });
    expect(((await (await call(root, undefined, nico)).json()) as SocialHome).schedules).toEqual([]);
    expect((await save({ revision, slots: [] })).ok).toBe(true);
    expect((await save({ revision })).status).toBe(409);
  });

  it("reserves a whole minute across different cuts, edits and batches", async () => {
    const at = Math.ceil(Date.now() / 60000) * 60000 + 7200000;
    const plans = await Promise.all([0, 59999].map(async offset => {
      const f = await final();
      const cut = f.piece.items[0]!;
      return { itemId: cut.id, versionId: cut.versionId, pieceId: f.piece.id, account, handle: "tinyacrobatics", caption: "Roll", at: at + offset };
    }));
    const send = (plans: unknown[]) => call(root + "/schedule", { plans });
    try {
      expect((await send(plans)).status).toBe(400);
      const results = await Promise.all(plans.map(p => send([p])));
      expect(results.map(r => r.status).sort()).toEqual([200,400]);
      const other = plans[results.findIndex(r => r.status === 400)]!;
      const batch = await call(root + "/batch", { plans: [other], confirm: true });
      expect(await batch.text()).toContain("Another post");
      const { ids } = await (await send([{ ...other, at: at+60000 }])).json() as {ids:string[]};
      const pending = (await home()).posts.find(p=>p.id===ids[0])!;
      expect((await call(root + "/schedule", {id: pending.id, revision: pending.revision, plans: [other]})).status).toBe(400);
    } finally {
      for(const p of plans) libraryDb().prepare("DELETE FROM social_schedule WHERE item=?").run(p.itemId);
    }
  });

  it("moves just the reviewed time, preserving trial settings and refusing stale or occupied minutes", async () => {
    const { id: itemId, versionId } = (await final()).piece.items[0]!;
    process.env.PUBLIC_ORIGIN = "https://studio.example.com";
    const at = Math.ceil(Date.now() / 60000) * 60000 + 600000;
    const plan = { itemId, versionId, account, at, trial: "manual", lateMinutes: 15, caption: "Hook" };
    try {
      const { ids } = (await (await call(root + "/schedule", { plans: [plan, { ...plan, at: at + 60000 }] })).json()) as { ids: string[] };
      const id = ids[0];
      const current = async () => (await home()).posts.find((p) => p.id === id)!;
      const { revision } = await current();
      const move = (time: number, headers = auth) => call(root + "/move", { id, revision, at: time }, headers);
      expect((await move(1)).status).toBe(400);
      expect((await move(at + 61000)).status).toBe(409);
      expect((await move(at + 120000, nico)).status).toBe(409);
      const moved = (await (await move(at + 120000)).json()) as { revision: string };
      expect(moved.revision).not.toBe(revision);
      expect(await current()).toMatchObject({ ...plan, at: at + 120000, revision: moved.revision });
      expect((await move(at)).status).toBe(409);
    } finally {
      libraryDb().prepare("DELETE FROM social_schedule WHERE item=?").run(itemId);
    }
  });

  it("only drafts for the chosen account and current cut, without scheduling", async () => {
    const { id: itemId, versionId } = (await final()).piece.items[0]!;
    const draft = { account, itemId, versionId, caption: "First hook", brief: "Keep it short" };
    const ai = await import("../ai-complete");
    const complete = vi.spyOn(ai, "completeWithFallback").mockResolvedValue("New hook");
    vi.spyOn(ai, "aiFor").mockReturnValue({});
    try {
      expect((await call(root + "/draft", { ...draft, versionId: "old" })).status).toBe(400);
      expect((await call(root + "/draft", draft, nico)).status).toBe(400);
      expect(complete).not.toHaveBeenCalled();
      expect(await (await call(root + "/draft", draft)).json()).toEqual({ caption: "New hook" });
      expect(complete.mock.calls[0]![0]).toContain("instagram");
      expect(JSON.parse(complete.mock.calls[0]![1])).toMatchObject({ draft: draft.caption, brief: draft.brief });
      expect((await home()).posts.some((p) => p.itemId === itemId)).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("uses the Workshop caption and excludes a whole piece when a sibling is hidden", async () => {
    const { registerLibrarySlot, resetLibrarySlots } = await import("./sources");
    const first = await final();
    const second = await final();
    const item = first.piece.items[0]!;
    const hidden = second.piece.items[0]!;
    const folder = path.join(dir, "workshop", "sessions", "tiny-session");
    mkdirSync(path.join(folder, "docs"), { recursive: true });
    writeFileSync(path.join(folder, "meta.json"), JSON.stringify({ id: "tiny-session", owner: "ana", title: "Tiny", sources: [], drafts: [] }));
    writeFileSync(path.join(folder, "docs", "tiny-doc.json"), JSON.stringify({
      id: "tiny-doc", sessionId: "tiny-session", kind: "reel", title: "Tiny", blocks: [{ id: "b1", text: "Tiny reel" }], versions: [],
      caption: { text: "Main caption" }, captions: { [item.id]: { text: "Hook A caption" } },
    }));
    libraryDb().prepare("UPDATE pieces SET workshop_session='tiny-session', workshop_doc='tiny-doc' WHERE id=?").run(first.piece.id);
    libraryDb().prepare("UPDATE piece_items SET piece_id=?, position=2 WHERE id=?").run(first.piece.id, hidden.id);
    const choices = async () => (await home()).videos.filter((v) => v.pieceId === first.piece.id);
    expect((await choices()).map((v) => v.caption)).toEqual(["Hook A caption", "Main caption"]);
    registerLibrarySlot("test", { policies: [{ sourceId: "library", canSee: (_v, r) => r.versionId !== hidden.versionId }] });
    try {
      expect(await choices()).toEqual([]);
      expect(await (await call(root + "/review-data", { pieces: [first.piece.id] })).json()).toMatchObject({ videos: [], posts: [] });
      expect((await call(first.at + "/publish")).status).toBe(404);
      const plan = {itemId: item.id, versionId: item.versionId, at: Date.now() + 60000, account, caption: "Hook A"};
      expect((await call(root + "/schedule", { plans: [plan] })).status).toBe(400);
    } finally {
      resetLibrarySlots();
    }
  });

  it("limits the live queue to recent successes while keeping older warnings, pending posts and full history", async () => {
    const f = await final();
    const { id: itemId, versionId } = f.piece.items[0]!;
    const insert = libraryDb().prepare(`INSERT INTO publications
      (id,piece_item_id,version_id,account,platform,handle,state,created_by,created_at,caption,error)
      VALUES(?,?,?,?,'instagram','tiny','done','ana',?,?,?)`);
    // Other dispatch tests advance the worker clock. Keep this history newer than their scheduled dates.
    const now = Date.now() + 7 * 86400000;
    const queue = async () => (await (await call(root + "?tab=queue")).json()) as SocialHome;
    const id = (n: number) => "history-" + itemId + "-" + n;
    try {
      for (let i=0;i<=41;i++) insert.run(id(i),itemId,versionId,account,now+i,"Saved " + i,i===0 ? "Missing caption" : null);
      const plan = {itemId, versionId, account, at: now + 600000, caption: "Next"};
      const { ids } = await (await call(root + "/schedule", {plans:[plan]})).json() as {ids:string[]};
      const live = await queue();
      expect(live.moreHistory).toBe(true);
      const rows = live.posts.filter(p=>p.itemId===itemId);
      expect(rows.filter(p=>p.state==="done" && !p.error)).toHaveLength(40);
      expect(rows.some(p=>p.id===id(0) && p.error)).toBe(true);
      expect(rows.some(p=>p.id===ids[0] && p.state==="scheduled")).toBe(true);
      expect(rows.some(p=>p.id===id(1))).toBe(false);
      expect((await home()).posts.find(p=>p.id===id(1))?.caption).toBe("Saved 1");
    } finally {
      libraryDb().prepare("DELETE FROM social_schedule WHERE item=?").run(itemId);
      libraryDb().prepare("DELETE FROM publications WHERE piece_item_id=?").run(itemId);
    }
  });

  it("replaces only the reviewed pending send and keeps the original file and caption in history", async () => {
    const seen = meta();
    const f = await final();
    const { id: itemId, versionId } = f.piece.items[0]!;
    const at = Date.now() + 60000;
    const plan = { itemId, versionId, at, account, caption: "Scheduled" };
    expect((await call(root + "/schedule", { plans: [plan] })).status).toBe(200);
    const view = await (await call(f.at + "/publish")).json() as PublishView;
    const pending = view.scheduled![0]!;
    expect(pending).toMatchObject(plan);
    const list = async () => ((await (await call("/api/library/" + LIB + "/pieces")).json()) as {pieces: Piece[]}).pieces.find((p) => p.id === f.piece.id);
    expect((await list())?.scheduled).toBe(true);
    const send = (revisions: string[]) => f.send({ accounts: [account], versionId,
      destinations: { [account]: { caption: "Immediate", pending: { action: "replace", revisions } } } });
    expect((await f.send({ accounts: [account] })).status).toBe(409);
    expect((await send(["stale"])).status).toBe(409);
    expect(seen).toEqual([]);
    expect((await send([pending.revision])).status).toBe(202);
    const result = await settled(f.at);
    expect((await list())?.scheduled).toBeUndefined();
    expect((await f.send({accounts: [account], destinations: { [account]: { caption: "Outdated", previous: null } } })).status).toBe(409);
    expect(result[0]).toMatchObject({ caption:"Immediate", versionId, label:"V1", state:"done" });
    expect((await send([pending.revision])).status).toBe(409);
    await dispatchDue(at + 1);
    expect(seen.filter((r) => r.url.endsWith("/media_publish"))).toHaveLength(1);
    const replacement = await final();
    libraryDb().prepare("UPDATE piece_items SET version_id=?,label='Later' WHERE id=?").run(replacement.piece.items[0]!.versionId!,itemId);
    expect((await home()).posts.find((p) => p.id === result[0]?.id)).toMatchObject({ label:"V1", caption:"Immediate", versionId });
    expect((await home()).posts.find((p) => p.id === pending.id)?.state).toBe("cancelled");
  });

  it("keeps deliberate repeats, sends different audiences and rejects a second unconfirmed attempt", async () => {
    process.env.PUBLIC_ORIGIN = "https://studio.example.com";
    const f = await final();
    const { id:itemId, versionId } = f.piece.items[0]!;
    const at = Date.now() + 60000;
    const seen = meta();
    const plan = {itemId, versionId, at, account, caption:"Later"};
    await call(root + "/schedule", { plans: [plan] });
    const q = (await home()).posts.find((p) => p.itemId === itemId)!;
    expect((await f.send({ accounts:[account,"facebook:pg1"], versionId, destinations:{
      [account]: {caption:"Instagram only", trial:"manual", pending:{action:"keep",revisions:[q.revision]}},
      "facebook:pg1":{caption:"Page only"},
    } })).status).toBe(202);
    await settled(f.at);
    expect(seen.find((r) => r.url.endsWith("/media"))?.body).toMatchObject({caption:"Instagram only",trial_params:{graduation_strategy:"MANUAL"}});
    expect(seen.find((r) => r.body.upload_phase === "finish")?.body).toMatchObject({description:"Page only"});
    await dispatchDue(at);
    await settled(f.at);
    expect(seen.filter((r) => r.url.endsWith("/media_publish"))).toHaveLength(2);
    meta((url) => url.endsWith("/media_publish") ? new Error("Lost response") : undefined);
    const other = await final();
    await other.send({accounts:[account]});
    const uncertain = (await settled(other.at))[0]!;
    expect(uncertain.state).toBe("unconfirmed");
    expect((await other.send({accounts:[account]})).status).toBe(409);
    meta();
    expect((await other.send({accounts:[account], destinations:{[account]:{caption:"Checked",retry:uncertain.id}}})).status).toBe(202);
    expect((await settled(other.at))[0]?.state).toBe("done");
  });

  it("refuses unavailable originals, unreachable trials, oversized captions and posts past a chosen window", async () => {
    const seen = meta();
    const f = await final();
    const { id:itemId, versionId } = f.piece.items[0]!;
    const at = Date.now() + 60000;
    const plan = {itemId,versionId,at,account,caption:"Try this"};
    expect((await f.send({accounts: [account, "facebook:pg1"], destinations: { [account]: {caption:"test"} } })).status).toBe(400);
    expect((await f.send({accounts: [account], trial:"auto", destinations: { [account]: {caption:"test"} } })).status).toBe(400);
    process.env.PUBLIC_ORIGIN = "https://";
    const submit = (extra: object) => call(root + "/schedule",{plans:[{...plan,...extra}]});
    expect((await submit({trial:"auto"})).status).toBe(400);
    expect((await submit({lateMinutes:15})).status).toBe(200);
    await dispatchDue(at + 48 * 3600000);
    expect((await home()).posts.find((p) => p.itemId === itemId)?.error).toContain("window passed");
    const patch = await app.request(f.at + "/items/" + itemId,{method:"PATCH",headers:auth,body:JSON.stringify({postDescription:"x".repeat(2201)})});
    expect(patch.status).toBe(400);
    libraryDb().prepare("UPDATE asset_versions SET source_key='absent' WHERE id=?").run(versionId!);
    expect((await submit({})).status).toBe(400);
    expect((await f.send({accounts:[account]})).status).toBe(409);
    expect(seen).toEqual([]);
  });

  it("schedules different destinations atomically, then sends the due trial once even with competing workers", async () => {
    process.env.PUBLIC_ORIGIN = "https://studio.example.com";
    const seen = meta();
    const f = await final();
    const { id: itemId, versionId } = f.piece.items[0]!;
    const at = Date.now() + 60000;
    const plan = { itemId, versionId, at, account, caption: "Trial hook", trial: "manual" };
    const fb = { ...plan, account: "facebook:pg1", at: at + 60000, caption: "Page hook", trial: undefined };
    const submit = (plans: unknown[]) => call(root + "/schedule", { plans });
    expect((await submit([plan, { ...fb, trial: "auto" }])).status).toBe(400);
    expect((await submit([plan, { ...fb, account: "tiktok:tt1" }])).status).toBe(400);
    expect((await submit([plan, plan])).status).toBe(400);
    expect((await home()).posts.filter((p) => p.itemId === itemId)).toHaveLength(0);
    expect((await submit([plan, fb])).status).toBe(200);
    const view = await home();
    expect(view.accounts.map((a) => a.key)).not.toContain("tiktok:tt1");
    const page = view.posts.find((p) => p.itemId === itemId && p.account === fb.account)!;
    expect(page.caption).toBe("Page hook");
    const edit = { id: page.id, revision: page.revision };
    expect((await call(root + "/cancel", edit, nico)).status).toBe(400);
    expect((await call(root + "/schedule", { ...edit, plans: [{ ...fb, at: at + 10000 }] })).status).toBe(200);
    expect((await call(root + "/cancel", edit)).status).toBe(400);
    const changed = (await home()).posts.find((p) => p.id === page.id)!;
    expect(changed.at).toBe(at + 10000);
    expect((await call(root + "/cancel", { ...edit, revision: changed.revision })).status).toBe(200);
    await dispatchDue(at - 1);
    expect(seen).toHaveLength(0);
    await Promise.all([dispatchDue(at), dispatchDue(at)]);
    await settled(f.at);
    await dispatchDue(at + 90000);
    expect(seen.filter((r) => r.url.endsWith("media_publish"))).toHaveLength(1);
    expect(seen.find((r) => r.url.endsWith("/media"))?.body).toMatchObject({ caption: "Trial hook", trial_params: { graduation_strategy: "MANUAL" } });
    expect((await home()).posts.filter((p) => p.itemId === itemId)).toMatchObject([{ state: "done", mediaId: "post1" }, { state: "cancelled" }]);
    expect(await (await call(root, undefined, nico)).text()).not.toContain(itemId);
  });

  it("does not send if publishing permission was revoked after scheduling", async () => {
    const seen = meta();
    const f = await final();
    const { id: itemId, versionId } = f.piece.items[0]!;
    const at = Date.now() + 60000;
    const plans = [{ itemId, versionId, at, account, caption: "Hook" }];
    expect((await call(root + "/schedule", { plans })).status).toBe(200);
    patchAccount("ana", account, { publishingPermission: "missing" });
    try {
      await dispatchDue(at);
      expect(seen).toHaveLength(0);
      expect((await home()).posts.find((p) => p.itemId === itemId)).toMatchObject({ state: "failed", error: expect.stringContaining("publishing") });
    } finally {
      patchAccount("ana", account, { publishingPermission: "granted" });
    }
  });

  it("refuses a changed video at dispatch", async () => {
    const seen = meta();
    const f = await final();
    const other = await final();
    const { id: itemId, versionId } = f.piece.items[0]!;
    const at = Date.now() + 50000;
    expect((await call(root + "/schedule", { plans: [{ itemId, versionId, account, at, caption: "" }] })).status).toBe(200);
    libraryDb().prepare("UPDATE piece_items SET version_id=? WHERE id=?").run(other.piece.items[0]!.versionId!, itemId);
    await dispatchDue(at);
    expect(seen).toHaveLength(0);
    expect((await home()).posts.find((p) => p.itemId === itemId)?.state).toBe("failed");
  });

  it("matches only new whole keywords, prioritizes pinned posts and never repeats a lost reply", async () => {
    const incoming = (id: string, text: string, at = Date.now() + 1000, author = "other") =>
      ({ id, text, timestamp: new Date(at).toISOString(), from: { id: author } });
    const seen = meta((url, b) => {
      if (url.includes("/me?")) return { id: "pg1" };
      if (url.includes("/ig1/media?")) return { data: [{ id: "reel", comments: { data: [
        incoming("before", "Guide", 1), incoming("own", "Guide", Date.now() + 5000, "ig1"), incoming("partial", "Guidelines"),
        incoming("one", "Hi, GUIDE!"), incoming("two", "guide"),
      ] } }] };
      if (url.includes("/messages?")) return (b.recipient as { comment_id: string }).comment_id === "two" ? new Error("lost") : { message_id: "m" };
    });
    const rule = { account, post: "", keywords: "guide, tips", message: "General", enabled: true };
    expect((await call(root + "/rules", { rule })).status).toBe(200);
    expect((await call(root + "/rules", { rule: { ...rule, post: "reel", message: "For this reel" } })).status).toBe(200);
    await Promise.all([checkReplies(), checkReplies()]);
    await checkReplies();
    const sent = seen.filter((r) => r.url.includes("/messages?"));
    expect(sent).toHaveLength(2);
    expect(sent[0]?.body).toEqual({ recipient: { comment_id: "one" }, message: { text: "For this reel" } });
    const result = (await home()).rules;
    expect(result[0]).toMatchObject({ sent: 1, failed: 1 });
    for (const r of result) expect((await call(root + "/rules", { id: r.id, revision: r.revision, rule: { ...r, enabled: false } })).status).toBe(200);
    const count = seen.length;
    await checkReplies();
    expect(seen).toHaveLength(count);
  });
});

it("only prepares reposts from the selected Instagram account and never takes a client download link", async () => {
  const route = "/api/library/social/repost-source";
  const body = { account: "instagram:ig1", mediaId: "123" };
  const seen = meta(() => ({ id: "123", owner: { id: "different" }, media_product_type: "REELS", media_url: "https://example.com/video" }));
  expect((await call(route, { ...body, mediaId: "https://example.com/video" })).status).toBe(400);
  expect((await call(route, body, nico)).status).toBe(400);
  expect(seen).toHaveLength(0);
  const refused = await call(route, body);
  expect(refused.status).toBe(400);
  expect(await refused.text()).toContain("does not belong");
  expect(seen).toHaveLength(1);
});

it("imports the selected Reel into Finals for review without posting or scheduling", async () => {
  const media = await import("./media/probe");
  const probe = vi.spyOn(media, "probe").mockResolvedValue(media.parseProbe({
    streams: [{ codec_type: "video", width: 1080, height: 1920 }], format: { duration: "12" },
  }));
  const summary = async () => ((await (await call("/api/library/social")).json()) as SocialHome).posts.length;
  const before = await summary();
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.includes("/456?")) return Response.json({
      id: "456", owner: { id: "ig1" }, media_product_type: "REELS", media_url: "https://example.com/clip", caption: "From Instagram",
    });
    if (url === "https://example.com/clip") return new Response("test reel bytes");
    throw new Error("Unexpected request");
  });
  try {
    const result = await call("/api/library/social/repost-source", { account: "instagram:ig1", mediaId: "456" });
    const video = await result.json();
    expect(video).toMatchObject({ caption: "From Instagram", libraryId: LIB, itemId: expect.any(String), versionId: expect.any(String) });
    const again = await call("/api/library/social/repost-source", { account: "instagram:ig1", mediaId: "456" });
    expect(await again.json()).toEqual(video);
    expect(await summary()).toBe(before);
  } finally {
    probe.mockRestore();
  }
});

it("cleans up interrupted and below-HD imports without reserving a publication", async () => {
  const media = await import("./media/probe");
  const probe = vi.spyOn(media, "probe").mockResolvedValue(media.parseProbe({
    streams: [{ codec_type: "video", width: 1079, height: 1920 }], format: { duration: "12" },
  }));
  let interrupt = true;
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.includes("/789?")) return Response.json({
      id: "789", owner: { id: "ig1" }, media_product_type: "REELS", media_url: "https://example.com/video",
    });
    return new Response(interrupt ? new ReadableStream({ start(c) { c.error(new Error("broken")); } }) : "small");
  });
  const count = () => libraryDb().prepare("SELECT count(*) n FROM publications").get()?.n;
  const before = count();
  try {
    for (const reason of ["interrupted", "full HD"]) {
      const result = await call("/api/library/social/repost-source", { account: "instagram:ig1", mediaId: "789" });
      expect(result.status).toBe(400);
      expect(await result.text()).toContain(reason);
      expect(readdirSync(dir).filter(n => n.startsWith("repost-"))).toEqual([]);
      interrupt = false;
    }
    expect(count()).toBe(before);
  } finally { probe.mockRestore(); }
});

it("saves account-scoped trial history and reversible corrections without repeating the import", async () => {
  const route = "/api/library/social/trial-ranking?account=instagram:ig1";
  const seen = meta(url => url.includes("/media?") ? { data: [
    { id: "789", media_product_type: "REELS", is_shared_to_feed: false, caption: "Sample" },
  ] } : url.includes("/videos?") ? { data: [] } : []);
  const load = async () => (await (await call(route, {})).json() as TrialRanking).rows.find(r => r.id === "789");
  expect(await load()).toMatchObject({ inferred: true });
  const count = seen.length;
  const update = (field: string, value: string | null, headers = auth) =>
    call("/api/library/social/trial-decision", { account: "instagram:ig1", mediaId: "789", field, value }, headers);
  expect((await update("match", "shared", nico)).status).toBe(400);
  expect((await update("classification", "trial")).status).toBe(200);
  expect((await update("match", "shared")).status).toBe(200);
  expect(await load()).toMatchObject({ facebook: "shared", classification: "trial" });
  await update("match", null);
  expect(await load()).toMatchObject({ facebook: "review", classification: "trial" });
  expect(seen.length).toBe(count);
});

it("loads paginated Instagram history within calendar boundaries and persists manual phone labels", async () => {
  const from = Date.parse("2025-05-01T06:00Z");
  const until = Date.parse("2025-06-01T06:00Z");
  const item = (id: string, at: number) => ({
    id, timestamp: new Date(at).toISOString(), media_product_type: "REELS", media_type: "VIDEO",
    permalink: "https://www.instagram.com/reel/" + id + "/", caption: "A clip", media_url: "https://example.com/private",
  });
  const seen = meta(url => url.includes("after=next") ?
    { data: [item("102", from - 1), { ...item("103", from), is_shared_to_feed: false }] } :
    { data: [item("100", until), item("101", until - 1)], paging: { next: "ignore", cursors: { after: "next" } } });
  const read = async () => (await (await call("/api/library/social/calendar-history?from=" + from + "&until=" + until)).json()) as SocialHome;
  const history = await read();
  expect(seen).toHaveLength(3);
  expect(history.posts.map(p => [p.mediaId, p.instagram?.kind, p.mobile])).toEqual([
    ["101", "Reel", null], ["103", "Likely trial", null],
  ]);
  expect(history.posts[1]?.trialStatus).toBeDefined();
  expect(history.posts[1]?.trialStatus?.released).toBeUndefined();
  expect(JSON.stringify(history)).not.toContain("private");
  const body = { account: "instagram:ig1", mediaId: "103", phone: true };
  const route = "/api/library/social/calendar-phone";
  expect((await call(route, body, nico)).status).toBe(400);
  expect((await call(route, body)).status).toBe(200);
  expect((await read()).posts[1]?.mobile).toBe(1);
  await call(route, { ...body, phone: false });
  expect((await read()).posts[1]?.mobile).toBeNull();
});

it("checks a published trial on the calendar before any trial report, keeping release and crossposting independent", async () => {
  process.env.PUBLIC_ORIGIN = "https://studio.example.com";
  const f = await final();
  meta();
  await f.send({ accounts: ["instagram:ig1"], trial: "auto" });
  expect(await settled(f.at)).toMatchObject([{ state: "done" }]);
  const at = Date.now();
  const read = async (shared: boolean, body: unknown) => {
    meta(url => url.includes("/media?") ? { data: [{
      id: "post1", media_product_type: "REELS", media_type: "VIDEO", is_shared_to_feed: shared,
      permalink: "https://www.instagram.com/reel/TINY1/", timestamp: new Date(at).toISOString(),
    }] } : [{ body }]);
    const res = await call("/api/library/social/calendar-history?from=" + (at - 10000) + "&until=" + (at + 10000));
    return ((await res.json()) as SocialHome).posts[0];
  };
  expect(await read(false, { data: [{ name: "crossposted_views", values: [{ value: 0 }] }] })).toMatchObject({
    instagram: { kind: "Trial" }, trialStatus: { released: false, crossposted: true },
  });
  expect(await read(true, { error: { message: "Media is not shared to Facebook" } })).toMatchObject({
    instagram: { kind: "Released trial" }, trialStatus: { released: true, crossposted: false },
  });
  expect((await read(true, { error: { message: "Permission denied" } }))?.trialStatus).toEqual({ released: true });
});

it("uses a public grid sighting even when Instagram says a Reel is outside the main feed", async () => {
  await final(); // Unrelated Finals items should not trigger access checks for these imports.
  const { accountDir, accountMetaPath } = await import("../lib/instagram/accounts");
  const id = "grid-test";
  const at = Date.now();
  mkdirSync(accountDir(id), { recursive: true });
  writeFileSync(accountMetaPath(id), JSON.stringify({ id, owner: "ana", igUserId: "ig1", username: "tinyacrobatics" }));
  writeFileSync(path.join(accountDir(id), "catalog.json"), JSON.stringify([
    { shortcode: "public1", visibility: "public", visibilityBasis: "grid" },
  ]));
  const posts = ["public1", "other1"].map(code => ({
    id: code, timestamp: new Date(at).toISOString(), media_product_type: "REELS", media_type: "VIDEO",
    permalink: "https://www.instagram.com/reel/" + code + "/", is_shared_to_feed: false,
  }));
  meta(url => url.includes("/media?") ? { data: posts } : []);
  const access = await import("./access");
  const checks = vi.spyOn(access, "mayWrite");
  try {
    const res = await call("/api/library/social/calendar-history?from=" + (at - 10000) + "&until=" + (at + 10000));
    const history = (await res.json() as SocialHome).posts;
    expect(history.map(p => p.instagram?.kind)).toEqual(["Reel", "Likely trial"]);
    expect(history[0]?.trialStatus).toBeUndefined();
    expect(history[1]?.trialStatus?.released).toBeUndefined();
    expect(checks).not.toHaveBeenCalled();
    const grid = await call("/api/library/social/grid?account=instagram:ig1");
    expect(await grid.json()).toMatchObject([{ shared: true }, { shared: false }]);
  } finally {
    checks.mockRestore();
    rmSync(accountDir(id), { recursive: true });
  }
});

it("checks release status for Compare trials even when the results have no views", async () => {
  process.env.PUBLIC_ORIGIN = "https://studio.example.com";
  const f = await final();
  meta();
  await f.send({ accounts: ["instagram:ig1"], trial: "manual" });
  expect(await settled(f.at)).toMatchObject([{ state: "done" }]);
  meta(url => url.includes("/insights?") ? { data: [] } : [{ body: { id: "post1", is_shared_to_feed: true } }]);
  const result = await call("/api/library/social/trials?account=instagram:ig1&piece=" + f.piece.id);
  expect(await result.json()).toMatchObject([{ id: "post1", released: true }]);
});

it("records mobile Publisher sessions for immediate and scheduled regular Reels", async () => {
  const { issueSession } = await import("../lib/clients");
  const { token } = issueSession({ subject: "ana", scopes: ["read", "write"], client: { deviceType: "mobile" } });
  const mobile = { ...auth, authorization: "Bearer " + token };
  const now = await final();
  const later = await final();
  const account = "instagram:ig1";
  const seen = meta();
  expect((await now.send({ accounts: [account], caption: "First" }, mobile)).status).toBe(202);
  await settled(now.at);
  const item = later.piece.items[0]!;
  const at = Date.now() + 30 * 86400000;
  const scheduled = await call("/api/library/social/schedule", {
    plans: [{ account, itemId: item.id, versionId: item.versionId, at, caption: "Next" }],
  }, mobile);
  expect(scheduled.status).toBe(200);
  const posts = ((await (await call("/api/library/social?tab=calendar")).json()) as SocialHome).posts;
  for (const id of [now.piece.items[0]!.id, item.id]) {
    expect(posts.find(p => p.itemId === id)).toMatchObject({ mobile: 1, trial: null });
  }
  expect(seen.find(r => r.url.endsWith("/ig1/media"))?.body).toMatchObject({ share_to_feed: true });
});
