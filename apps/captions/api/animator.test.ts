import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ANIMATOR_APP_KIND, ANIMATOR_CLI_KIND, CARDS_ALPHA_KIND, CARDS_DRAW_KIND, type CardsDraw } from "../contracts/devices";

const aiMock = vi.hoisted(() => ({
  impl: null as ((actor: string, prompt: { system: string; user: string }, images: unknown[], parse: (text: string) => unknown, signal?: AbortSignal) => Promise<unknown>) | null,
}));
vi.mock("./editor/cards/step", async (importOriginal) => {
  const real = await importOriginal<typeof import("./editor/cards/step")>();
  return {
    ...real,
    answer: (...args: Parameters<typeof real.answer>) => (aiMock.impl ? (aiMock.impl(...args) as ReturnType<typeof real.answer>) : real.answer(...args)),
  };
});

const dir = mkdtempSync(path.join(tmpdir(), "animator-test-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "animator-test-secret";

const { createUser, setOff, setRead } = await import("./users");
const app = (await import("./boot")).default;
const { pairDevice, touchDevice } = await import("./lib/devices");

const cookies: Record<string, string> = {};
async function login(username: string, opts: { off?: string[]; read?: string[] } = {}) {
  const u = createUser(username, "password1", { role: "user" });
  setOff(u, opts.off ?? []);
  if (opts.read) setRead(u, opts.read);
  const res = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password: "password1" }),
  });
  cookies[username] = res.headers.get("set-cookie")!.split(";")[0]!;
}

const call = (user: string, method: string, url: string, body?: unknown, extraHeaders: Record<string, string> = {}) =>
  app.request(url, {
    method,
    headers: {
      cookie: cookies[user]!,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...extraHeaders,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const FAKE_MP4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00]);
const FAKE_WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81, 0x01]);
// Minimal valid 1×1 PNG
const FAKE_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cfc000000301010018dd8db00000000049454e44ae426082",
  "hex",
);

const VALID_SCRIPT = `function kitFrame(t, card) {
  document.getElementById("stage").textContent = card.text + " " + t.toFixed(2);
}`;

async function claim(token: string, kinds: string[]) {
  const res = await app.request("/api/devices/relay/editor/claim", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ kinds }),
  });
  return (await res.json()) as { job: { id: number; kind: string; editId: string; variant: string } | null };
}

async function uploadCard(token: string, jobId: number, cardId: string, clip: Buffer, ext: "mp4" | "webm") {
  const form = new FormData();
  form.append("clip", new File([clip], `clip.${ext}`, { type: ext === "webm" ? "video/webm" : "video/mp4" }));
  form.append("still", new File([FAKE_PNG], "first.png", { type: "image/png" }));
  form.append("still", new File([FAKE_PNG], "middle.png", { type: "image/png" }));
  form.append("still", new File([FAKE_PNG], "last.png", { type: "image/png" }));
  return app.request(`/api/devices/relay/editor/job/${jobId}/cards/${cardId}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: form,
  });
}

describe("standalone Animator API", () => {
  let macBasic: ReturnType<typeof pairDevice>;
  let macAlpha: ReturnType<typeof pairDevice>;

  beforeAll(async () => {
    await login("maker", { off: ["editor"] }); // Editor switched off, Animator stays on
    await login("reader", { read: ["animator"] });
    await login("blocked", { off: ["animator"] });
    macBasic = pairDevice("maker", "Mac Basic");
    macAlpha = pairDevice("maker", "Mac Alpha");
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("enforces tool gates, read-only mode, and exposes Animation styles even when Editor is off", async () => {
    expect((await call("blocked", "GET", "/api/animator")).status).toBe(403);
    expect((await call("reader", "GET", "/api/animator")).status).toBe(200);
    expect((await call("reader", "POST", "/api/animator", { name: "Blocked write" })).status).toBe(403);

    // maker has editor turned off, yet /api/animator/styles still works
    expect((await call("maker", "GET", "/api/editor")).status).toBe(403);
    const styleRes = await call("maker", "POST", "/api/animator/styles", { name: "Tiny Acrobatics Kinetic", brief: "Bold high-contrast cards" });
    expect(styleRes.status).toBe(200);
    const style = (await styleRes.json()) as { id: string; name: string };
    expect(style.name).toBe("Tiny Acrobatics Kinetic");
  });

  it("supports CRUD, script validation, Mac cards-draw MP4 render, Range playback, and liking stills", async () => {
    const styleRes = await call("maker", "POST", "/api/animator/styles", { name: "Bold Type", brief: "Crisp sans-serif" });
    const style = (await styleRes.json()) as { id: string };

    const created = await call("maker", "POST", "/api/animator", {
      name: "Intro Card",
      text: "Tiny Acrobatics",
      note: "Pop in with clean easing",
      styleId: style.id,
      width: 1080,
      height: 1920,
      fps: 30,
      seconds: 2.5,
      mode: "cutaway",
    });
    expect(created.status).toBe(201);
    const { item } = (await created.json()) as { item: { id: string; name: string; status: string } };
    expect(item.name).toBe("Intro Card");
    expect(item.status).toBe("draft");

    // Offline Mac is rejected before queuing
    const noMac = await call("maker", "POST", `/api/animator/${item.id}/draw`, { mode: "script", script: VALID_SCRIPT });
    expect(noMac.status).toBe(409);

    // Bring basic Mac online by advertising CARDS_DRAW_KIND on a claim
    touchDevice(macBasic.device.id);
    await claim(macBasic.token, [CARDS_DRAW_KIND]);

    // Invalid JS syntax is rejected without executing on server
    const badScript = await call("maker", "POST", `/api/animator/${item.id}/draw`, { mode: "script", script: "function kitFrame(t { broken" });
    expect(badScript.status).toBe(400);

    // Valid custom script queues a Mac cards-draw job
    const queued = await call("maker", "POST", `/api/animator/${item.id}/draw`, { mode: "script", script: VALID_SCRIPT });
    expect(queued.status).toBe(200);
    expect(((await queued.json()) as { item: { status: string } }).item.status).toBe("queued");

    // Mac claims the job, reads cards payload, uploads MP4 + 3 stills, marks done
    const claimed = await claim(macBasic.token, [CARDS_DRAW_KIND]);
    expect(claimed.job).toMatchObject({ kind: CARDS_DRAW_KIND, editId: "animator" });
    const jobId = claimed.job!.id;

    const payloadRes = await app.request(`/api/devices/relay/editor/job/${jobId}/cards`, {
      headers: { authorization: `Bearer ${macBasic.token}` },
    });
    expect(payloadRes.status).toBe(200);
    const payload = (await payloadRes.json()) as CardsDraw;
    expect(payload.width).toBe(1080);
    expect(payload.height).toBe(1920);
    expect(payload.script).toContain("kitFrame");
    expect(payload.cards).toHaveLength(1);
    expect(payload.cards[0]!.id).toBe("c1");
    expect(payload.cards[0]!.transparent).toBeUndefined();

    const up = await uploadCard(macBasic.token, jobId, "c1", FAKE_MP4, "mp4");
    expect(up.status).toBe(200);

    const done = await app.request(`/api/devices/relay/editor/job/${jobId}/done`, {
      method: "POST",
      headers: { authorization: `Bearer ${macBasic.token}` },
    });
    expect(done.status).toBe(200);

    // Animation is now done with clip + stills
    const detail = (await (await call("maker", "GET", `/api/animator/${item.id}`)).json()) as {
      item: { status: string; hasClip: boolean; hasStill: boolean; rev: number };
    };
    expect(detail.item).toMatchObject({ status: "done", hasClip: true, hasStill: true, rev: 1 });

    // Range request + download header work
    const rangeRes = await call("maker", "GET", `/api/animator/${item.id}/clip`, undefined, { range: "bytes=0-7" });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("content-type")).toBe("video/mp4");
    expect(Buffer.from(await rangeRes.arrayBuffer()).length).toBe(8);

    const dlRes = await call("maker", "GET", `/api/animator/${item.id}/clip?download=1`);
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get("content-disposition")).toBe('attachment; filename="Intro Card.mp4"');
    expect(dlRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(dlRes.headers.get("content-security-policy")).toBe("sandbox");
    expect(dlRes.headers.get("cache-control")).toBe("no-store");

    const stillRes = await call("maker", "GET", `/api/animator/${item.id}/still/middle`);
    expect(stillRes.status).toBe(200);
    expect(stillRes.headers.get("content-type")).toBe("image/png");
    expect(stillRes.headers.get("x-content-type-options")).toBe("nosniff");

    // Like saves middle.png into the chosen Animation style's Made & liked
    const liked = await call("maker", "POST", `/api/animator/${item.id}/like`, {});
    expect(liked.status).toBe(200);
    const stylesAfter = (await (await call("maker", "GET", "/api/animator/styles")).json()) as {
      styles: { id: string; pictures: { kind: string }[] }[];
    };
    const foundStyle = stylesAfter.styles.find((s) => s.id === style.id);
    expect(foundStyle?.pictures.some((p) => p.kind === "made")).toBe(true);

    // Delete removes the animation
    expect((await call("maker", "DELETE", `/api/animator/${item.id}`)).status).toBe(200);
    expect((await call("maker", "GET", `/api/animator/${item.id}`)).status).toBe(404);
  });

  it("routes transparent overlay animations only to alpha-capable Macs and records script errors immediately", async () => {
    const created = await call("maker", "POST", "/api/animator", {
      name: "Lower Third",
      text: "Host Name",
      mode: "overlay",
      width: 1920,
      height: 1080,
    });
    const { item } = (await created.json()) as { item: { id: string } };

    // Only basic Mac is online -> needs_update 409
    const needsUpdate = await call("maker", "POST", `/api/animator/${item.id}/draw`, { mode: "script", script: VALID_SCRIPT });
    expect(needsUpdate.status).toBe(409);
    expect(((await needsUpdate.json()) as { error: string }).error).toContain("Update Creator Toolset");

    // Bring alpha-capable Mac online
    touchDevice(macAlpha.device.id);
    await claim(macAlpha.token, [CARDS_DRAW_KIND, CARDS_ALPHA_KIND]);

    const queued = await call("maker", "POST", `/api/animator/${item.id}/draw`, { mode: "script", script: VALID_SCRIPT });
    expect(queued.status).toBe(200);

    // Basic Mac cannot claim transparent overlay job
    expect((await claim(macBasic.token, [CARDS_DRAW_KIND])).job).toBeNull();

    // Alpha Mac claims it and receives transparent: true
    const claimed = await claim(macAlpha.token, [CARDS_DRAW_KIND, CARDS_ALPHA_KIND]);
    expect(claimed.job).not.toBeNull();
    const jobId = claimed.job!.id;
    const payload = (await (
      await app.request(`/api/devices/relay/editor/job/${jobId}/cards`, {
        headers: { authorization: `Bearer ${macAlpha.token}` },
      })
    ).json()) as CardsDraw;
    expect(payload.cards[0]!.transparent).toBe(true);

    // Simulate script throwing on Mac -> immediately fails animation with clear error
    const failRes = await app.request(`/api/devices/relay/editor/job/${jobId}/fail`, {
      method: "POST",
      headers: { authorization: `Bearer ${macAlpha.token}`, "content-type": "application/json" },
      body: JSON.stringify({ error: "Card 1 of 1 has a script that failed (ReferenceError: x is not defined)." }),
    });
    expect(failRes.status).toBe(200);
    const failedDetail = (await (await call("maker", "GET", `/api/animator/${item.id}`)).json()) as {
      item: { status: string; error?: string };
    };
    expect(failedDetail.item.status).toBe("failed");
    expect(failedDetail.item.error).toContain("ReferenceError");

    // Re-queue and complete with valid WebM
    expect((await call("maker", "POST", `/api/animator/${item.id}/draw`, { mode: "script", script: VALID_SCRIPT })).status).toBe(200);
    const claimed2 = await claim(macAlpha.token, [CARDS_DRAW_KIND, CARDS_ALPHA_KIND]);
    expect(claimed2.job).not.toBeNull();
    expect((await uploadCard(macAlpha.token, claimed2.job!.id, "c1", FAKE_WEBM, "webm")).status).toBe(200);
    expect(
      (
        await app.request(`/api/devices/relay/editor/job/${claimed2.job!.id}/done`, {
          method: "POST",
          headers: { authorization: `Bearer ${macAlpha.token}` },
        })
      ).status,
    ).toBe(200);

    const webmRes = await call("maker", "GET", `/api/animator/${item.id}/clip`);
    expect(webmRes.status).toBe(200);
    expect(webmRes.headers.get("content-type")).toBe("video/webm");
  });

  it("keeps finished clips playable and completes in-flight draws when switching background mode, and encodes non-ASCII download names", async () => {
    touchDevice(macBasic.device.id);
    await claim(macBasic.token, [CARDS_DRAW_KIND]);

    const created = await call("maker", "POST", "/api/animator", {
      name: "Ääni & Titel",
      text: "Switch mode test",
      fps: 30,
      mode: "cutaway",
    });
    const { item } = (await created.json()) as { item: { id: string } };

    // Queue a cutaway draw and claim it on the Mac
    expect((await call("maker", "POST", `/api/animator/${item.id}/draw`, { mode: "script", script: VALID_SCRIPT })).status).toBe(200);
    const claimed = await claim(macBasic.token, [CARDS_DRAW_KIND]);
    expect(claimed.job).not.toBeNull();
    const jobId = claimed.job!.id;

    // While the Mac is drawing MP4, the user switches mode to overlay for the next draw
    const switchedMidDraw = await call("maker", "PATCH", `/api/animator/${item.id}`, { mode: "overlay", fps: 60 });
    expect(switchedMidDraw.status).toBe(200);

    // Mac finishes uploading the MP4 that was actually drawn -> succeeds and records clipMode: "cutaway"
    expect((await uploadCard(macBasic.token, jobId, "c1", FAKE_MP4, "mp4")).status).toBe(200);
    expect(
      (
        await app.request(`/api/devices/relay/editor/job/${jobId}/done`, {
          method: "POST",
          headers: { authorization: `Bearer ${macBasic.token}` },
        })
      ).status,
    ).toBe(200);

    const detail = (await (await call("maker", "GET", `/api/animator/${item.id}`)).json()) as {
      item: { status: string; mode: string; clipMode?: string; hasClip: boolean; rev: number };
    };
    expect(detail.item).toMatchObject({ status: "done", mode: "overlay", fps: 60, clipMode: "cutaway", clipFps: 30, clipRev: 1, hasClip: true, rev: 1 });

    // Clip still plays as MP4 even though mode is now overlay, and download preserves UTF-8 filename
    const dlRes = await call("maker", "GET", `/api/animator/${item.id}/clip?download=1`);
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get("content-type")).toBe("video/mp4");
    expect(dlRes.headers.get("content-disposition")).toContain("filename*=UTF-8''");
    expect(dlRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(dlRes.headers.get("content-security-policy")).toBe("sandbox");
  });

  it("handles POST /:id/stop, restart-interrupted writing state, AI input validation, and workspace cleanup", async () => {
    const { readAnimatorMeta, writeAnimatorMetaSync, workspaceAnimations } = await import("./animator-store");
    const { dropAnimation } = await import("./animator");

    touchDevice(macBasic.device.id);
    await claim(macBasic.token, [CARDS_DRAW_KIND]);

    // AI draw requires either text or note
    const emptyRes = await call("maker", "POST", "/api/animator", { name: "Empty", mode: "cutaway" });
    const { item: emptyItem } = (await emptyRes.json()) as { item: { id: string } };
    const noText = await call("maker", "POST", `/api/animator/${emptyItem.id}/draw`, { mode: "ai" });
    expect(noText.status).toBe(400);

    // Queue a draft draw, then stop -> withdraws job and reverts to draft
    expect((await call("maker", "POST", `/api/animator/${emptyItem.id}/draw`, { mode: "script", script: VALID_SCRIPT })).status).toBe(200);
    const stoppedDraft = (await (await call("maker", "POST", `/api/animator/${emptyItem.id}/stop`)).json()) as {
      item: { status: string; hasClip: boolean };
    };
    expect(stoppedDraft.item).toMatchObject({ status: "draft", hasClip: false });
    expect((await claim(macBasic.token, [CARDS_DRAW_KIND])).job).toBeNull();

    // Complete a draw, queue a second draw, then stop -> reverts to done with clip intact
    expect((await call("maker", "POST", `/api/animator/${emptyItem.id}/draw`, { mode: "script", script: VALID_SCRIPT })).status).toBe(200);
    const c1 = await claim(macBasic.token, [CARDS_DRAW_KIND]);
    expect((await uploadCard(macBasic.token, c1.job!.id, "c1", FAKE_MP4, "mp4")).status).toBe(200);
    expect(
      (
        await app.request(`/api/devices/relay/editor/job/${c1.job!.id}/done`, {
          method: "POST",
          headers: { authorization: `Bearer ${macBasic.token}` },
        })
      ).status,
    ).toBe(200);
    expect((await call("maker", "POST", `/api/animator/${emptyItem.id}/draw`, { mode: "script", script: VALID_SCRIPT })).status).toBe(200);
    const stoppedDone = (await (await call("maker", "POST", `/api/animator/${emptyItem.id}/stop`)).json()) as {
      item: { status: string; hasClip: boolean };
    };
    expect(stoppedDone.item).toMatchObject({ status: "done", hasClip: true });

    // Simulate server restart while status === "writing" (no live AbortController in writing Map)
    const meta = readAnimatorMeta("maker", emptyItem.id)!;
    meta.status = "writing";
    meta.error = undefined;
    writeAnimatorMetaSync(meta);
    const afterRestart = (await (await call("maker", "GET", `/api/animator/${emptyItem.id}`)).json()) as {
      item: { status: string; error?: string };
    };
    expect(afterRestart.item.status).toBe("failed");
    expect(afterRestart.item.error).toContain("server restart");

    // Workspace cleanup drops only animations belonging to the deleted workspace
    const wsA = "aaaaaaaa-0000-4000-8000-000000000001";
    const wsB = "aaaaaaaa-0000-4000-8000-000000000002";
    const mA = readAnimatorMeta("maker", emptyItem.id)!;
    mA.projectId = wsA;
    writeAnimatorMetaSync(mA);
    const keepRes = await call("maker", "POST", "/api/animator", { name: "Keep Me", mode: "cutaway" });
    const { item: keepItem } = (await keepRes.json()) as { item: { id: string } };
    const mB = readAnimatorMeta("maker", keepItem.id)!;
    mB.projectId = wsB;
    writeAnimatorMetaSync(mB);

    const found = await workspaceAnimations("maker", (p) => p === wsA, (id) => dropAnimation("maker", id));
    expect(found.n).toBe(1);
    await found.drop();
    expect(readAnimatorMeta("maker", emptyItem.id)).toBeNull();
    expect(readAnimatorMeta("maker", keepItem.id)).not.toBeNull();
  });

  it("runs AI generation, preserves active writes on invalid draw, records lease-expired errors for fix:true, and ignores late replies after stop", async () => {
    const { libraryDb } = await import("./library/db");
    const { MAX_ATTEMPTS } = await import("./library/jobs");
    const { tick } = await import("./editor/worker");
    const { readAnimatorMeta, readAnimatorScript } = await import("./animator-store");

    touchDevice(macBasic.device.id);
    await claim(macBasic.token, [CARDS_DRAW_KIND]);

    const created = await call("maker", "POST", "/api/animator", {
      name: "AI Card",
      text: "Hello AI",
      mode: "cutaway",
    });
    const { item } = (await created.json()) as { item: { id: string } };

    const prompts: { system: string; user: string }[] = [];
    let releaseFirst!: (script: string) => void;
    let firstSignal: AbortSignal | undefined;
    aiMock.impl = async (_actor, prompt, _images, parse, signal) => {
      prompts.push(prompt);
      firstSignal = signal;
      const out = await new Promise<string>((resolve) => {
        releaseFirst = resolve;
      });
      return parse(out);
    };

    try {
      const startRes = await call("maker", "POST", `/api/animator/${item.id}/draw`, { mode: "ai" });
      expect(startRes.status).toBe(202);
      expect(((await startRes.json()) as { item: { status: string } }).item.status).toBe("writing");

      // An invalid custom-script request while AI is writing must return 400 without aborting the live write
      const badWhileWriting = await call("maker", "POST", `/api/animator/${item.id}/draw`, { mode: "script", script: "function kitFrame( { bad" });
      expect(badWhileWriting.status).toBe(400);
      expect(firstSignal?.aborted).toBe(false);
      const stillWriting = (await (await call("maker", "GET", `/api/animator/${item.id}`)).json()) as { item: { status: string } };
      expect(stillWriting.item.status).toBe("writing");

      // Resolve the AI call -> writes script and queues a Mac draw job
      const generated = `function kitFrame(t, card) { document.getElementById("stage").textContent = "v1 " + card.text; }`;
      releaseFirst(generated);
      await vi.waitFor(() => {
        expect(readAnimatorMeta("maker", item.id)?.status).toBe("queued");
      });
      expect(readAnimatorScript("maker", item.id)).toContain("v1 ");

      // Simulate lease expiry after MAX_ATTEMPTS -> worker tick marks meta failed with error recorded
      const claimed = await claim(macBasic.token, [CARDS_DRAW_KIND]);
      expect(claimed.job).not.toBeNull();
      libraryDb()
        .prepare("UPDATE edit_jobs SET attempts = ?, lease_until = ? WHERE id = ?")
        .run(MAX_ATTEMPTS, Date.now() - 10_000, claimed.job!.id);
      await tick();

      const afterExpire = readAnimatorMeta("maker", item.id)!;
      expect(afterExpire.status).toBe("failed");
      expect(afterExpire.error).toBe("lease expired");

      // fix: true passes the recorded error into fixPrompt, and stop aborts a late AI reply
      let releaseFix!: (script: string) => void;
      let fixSignal: AbortSignal | undefined;
      aiMock.impl = async (_actor, prompt, _images, parse, signal) => {
        prompts.push(prompt);
        fixSignal = signal;
        const out = await new Promise<string>((resolve) => {
          releaseFix = resolve;
        });
        return parse(out);
      };

      const fixRes = await call("maker", "POST", `/api/animator/${item.id}/draw`, { mode: "ai", fix: true });
      expect(fixRes.status).toBe(202);
      await vi.waitFor(() => expect(prompts.length).toBe(2));
      expect(prompts[1]!.user).toContain("lease expired");

      // Stop aborts the in-flight AI write; a late resolution must not overwrite script.js or re-queue
      const stopRes = await call("maker", "POST", `/api/animator/${item.id}/stop`);
      expect(stopRes.status).toBe(200);
      expect(fixSignal?.aborted).toBe(true);
      releaseFix(`function kitFrame(t, card) { document.getElementById("stage").textContent = "late"; }`);
      await new Promise((r) => setTimeout(r, 20));
      expect(readAnimatorScript("maker", item.id)).toContain("v1 ");
      expect(readAnimatorMeta("maker", item.id)?.status).toBe("draft");
      expect((await claim(macBasic.token, [CARDS_DRAW_KIND])).job).toBeNull();
    } finally {
      aiMock.impl = null;
    }
  });

  it("defaults to kit on Cloud when no layered-capable Mac is online, supports engine switching, and relays build + render via a paired Mac", async () => {
    const { resetEffectCraftCache } = await import("./effectcraft");
    const prevServer = process.env.CT_SERVER;
    process.env.CT_SERVER = "cloud";
    resetEffectCraftCache();

    try {
      // 1. No layered-capable Mac online -> GET /api/animator reports cli:false and POST defaults to kit
      const listEmpty = (await (await call("maker", "GET", "/api/animator")).json()) as {
        effectcraft: { cli: boolean; app: boolean; remote?: boolean };
      };
      expect(listEmpty.effectcraft).toEqual({ cli: false, app: false });

      const createdKit = await call("maker", "POST", "/api/animator", { name: "Cloud Kit Default", text: "Hello" });
      expect(createdKit.status).toBe(201);
      const { item: kitItem } = (await createdKit.json()) as { item: { id: string; engine: string } };
      expect(kitItem.engine).toBe("kit");

      // PATCH allows switching engine cleanly between kit and effectcraft
      const switched = await call("maker", "PATCH", `/api/animator/${kitItem.id}`, { engine: "effectcraft" });
      expect(switched.status).toBe(200);
      expect(((await switched.json()) as { item: { engine: string } }).item.engine).toBe("effectcraft");

      const switchedBack = await call("maker", "PATCH", `/api/animator/${kitItem.id}`, { engine: "kit" });
      expect(switchedBack.status).toBe(200);
      expect(((await switchedBack.json()) as { item: { engine: string } }).item.engine).toBe("kit");

      // 2. Pair a Mac advertising animator-cli + animator-app -> status flips to remote:true and POST defaults to effectcraft
      const macAnim = pairDevice("maker", "Mac Animator");
      touchDevice(macAnim.device.id);
      await claim(macAnim.token, [ANIMATOR_CLI_KIND, ANIMATOR_APP_KIND]);

      const listRemote = (await (await call("maker", "GET", "/api/animator")).json()) as {
        effectcraft: { cli: boolean; app: boolean; remote?: boolean };
      };
      expect(listRemote.effectcraft).toEqual({ cli: true, app: true, remote: true });

      const createdLayered = await call("maker", "POST", "/api/animator", {
        name: "Remote Layered",
        text: "Mac Rendered",
        mode: "overlay",
      });
      expect(createdLayered.status).toBe(201);
      const { item: layered } = (await createdLayered.json()) as { item: { id: string; engine: string } };
      expect(layered.engine).toBe("effectcraft");

      const fakeInfo = {
        compName: "Remote Layered",
        width: 1080,
        height: 1920,
        fps: 30,
        duration: 2,
        layers: [{ id: 1, index: 1, name: "Headline", type: "text", in: 0, out: 2, parent: null, threeD: false, enabled: true }],
      };

      // 3. Relay build: POST /build awaits Mac claiming animator-cli, reading input, and posting project + info
      const buildPromise = call("maker", "POST", `/api/animator/${layered.id}/build`, {
        script: "// starter script",
        preview: false,
      });

      let buildJob: { id: number; kind: string; options?: Record<string, string> } | null = null;
      await vi.waitFor(async () => {
        const res = await claim(macAnim.token, [ANIMATOR_CLI_KIND, ANIMATOR_APP_KIND]);
        if (res.job) buildJob = res.job as typeof buildJob;
        expect(buildJob).not.toBeNull();
      });
      expect(buildJob!.kind).toBe(ANIMATOR_CLI_KIND);
      expect(buildJob!.options?.op).toBe("build");

      const inRes = await app.request(`/api/devices/relay/job/${ANIMATOR_CLI_KIND}/${buildJob!.id}`, {
        headers: { authorization: `Bearer ${macAnim.token}` },
      });
      expect(inRes.status).toBe(200);
      expect(((await inRes.json()) as { script: string }).script).toBe("// starter script");

      const ansRes = await app.request(`/api/devices/relay/job/${ANIMATOR_CLI_KIND}/${buildJob!.id}`, {
        method: "POST",
        headers: { authorization: `Bearer ${macAnim.token}`, "content-type": "application/json" },
        body: JSON.stringify({
          info: fakeInfo,
          output: "ok",
          durationMs: 42,
          projectBase64: Buffer.from("FAKE_ECPROJ").toString("base64"),
        }),
      });
      expect(ansRes.status).toBe(200);

      const buildHttp = await buildPromise;
      expect(buildHttp.status).toBe(200);
      const buildBody = (await buildHttp.json()) as { item: { hasProject: boolean; layers: unknown[] } };
      expect(buildBody.item.hasProject).toBe(true);
      expect(buildBody.item.layers).toHaveLength(1);

      // 4. Relay render: Mac uploads WebM clip via /file then posts stills + sheet + info
      const renderPromise = call("maker", "POST", `/api/animator/${layered.id}/render`, { mode: "overlay" });

      let renderJob: { id: number; kind: string; options?: Record<string, string> } | null = null;
      await vi.waitFor(async () => {
        const res = await claim(macAnim.token, [ANIMATOR_CLI_KIND, ANIMATOR_APP_KIND]);
        if (res.job) renderJob = res.job as typeof renderJob;
        expect(renderJob).not.toBeNull();
      });
      expect(renderJob!.options?.op).toBe("render");

      const upRes = await app.request(`/api/devices/relay/job/${ANIMATOR_CLI_KIND}/${renderJob!.id}/file?name=clip.webm`, {
        method: "POST",
        headers: { authorization: `Bearer ${macAnim.token}`, "content-type": "video/webm" },
        body: FAKE_WEBM,
      });
      expect(upRes.status).toBe(200);

      const renderDone = await app.request(`/api/devices/relay/job/${ANIMATOR_CLI_KIND}/${renderJob!.id}`, {
        method: "POST",
        headers: { authorization: `Bearer ${macAnim.token}`, "content-type": "application/json" },
        body: JSON.stringify({
          info: fakeInfo,
          stills: {
            first: FAKE_PNG.toString("base64"),
            middle: FAKE_PNG.toString("base64"),
            last: FAKE_PNG.toString("base64"),
          },
          bytes: FAKE_WEBM.length,
          durationMs: 120,
        }),
      });
      expect(renderDone.status).toBe(200);

      const renderHttp = await renderPromise;
      expect(renderHttp.status).toBe(200);
      const rendered = (await renderHttp.json()) as { item: { status: string; hasClip: boolean; hasStill: boolean } };
      expect(rendered.item).toMatchObject({ status: "done", hasClip: true, hasStill: true });

      const clipRes = await call("maker", "GET", `/api/animator/${layered.id}/clip`);
      expect(clipRes.status).toBe(200);
      expect(clipRes.headers.get("content-type")).toBe("video/webm");
    } finally {
      if (prevServer === undefined) delete process.env.CT_SERVER;
      else process.env.CT_SERVER = prevServer;
      resetEffectCraftCache();
    }
  });

  it("handles engine-switch failure reset, same-Mac app capability, concurrent render 409, mid-relay delete, and open auto-build failures", async () => {
    const { existsSync } = await import("node:fs");
    const { animatorItemDir, readAnimatorMeta, writeAnimatorMetaSync } = await import("./animator-store");
    const { resetEffectCraftCache } = await import("./effectcraft");
    const prevServer = process.env.CT_SERVER;
    process.env.CT_SERVER = "cloud";
    resetEffectCraftCache();

    try {
      await login("relay2");
      const macCliOnly = pairDevice("relay2", "Mac CLI Only");
      const macAppOnly = pairDevice("relay2", "Mac App Only");
      touchDevice(macCliOnly.device.id);
      touchDevice(macAppOnly.device.id);
      await claim(macCliOnly.token, [ANIMATOR_CLI_KIND]);
      await claim(macAppOnly.token, [ANIMATOR_APP_KIND]);

      // App capability is only true when CLI and app live on the SAME online Mac
      const splitStatus = (await (await call("relay2", "GET", "/api/animator")).json()) as {
        effectcraft: { cli: boolean; app: boolean; remote?: boolean };
      };
      expect(splitStatus.effectcraft).toEqual({ cli: true, app: false, remote: true });

      const created = await call("relay2", "POST", "/api/animator", { name: "Relay Edge Cases", text: "Hi", mode: "cutaway" });
      expect(created.status).toBe(201);
      const { item } = (await created.json()) as { item: { id: string } };

      // Switching engine clears stale failed status & error
      const m = readAnimatorMeta("relay2", item.id)!;
      m.status = "failed";
      m.error = "Old failure";
      writeAnimatorMetaSync(m);
      const switched = await call("relay2", "PATCH", `/api/animator/${item.id}`, { engine: "kit" });
      expect(switched.status).toBe(200);
      expect(((await switched.json()) as { item: { engine: string; status: string; error?: string } }).item).toMatchObject({
        engine: "kit",
        status: "draft",
      });
      expect(readAnimatorMeta("relay2", item.id)?.error).toBeUndefined();
      expect((await call("relay2", "PATCH", `/api/animator/${item.id}`, { engine: "effectcraft" })).status).toBe(200);

      // POST /:id/open auto-build failure returns 409 JSON (not unhandled 500)
      const openPromise = call("relay2", "POST", `/api/animator/${item.id}/open`, {});
      let openBuildJob: { id: number } | null = null;
      await vi.waitFor(async () => {
        const res = await claim(macCliOnly.token, [ANIMATOR_CLI_KIND]);
        if (res.job) openBuildJob = res.job;
        expect(openBuildJob).not.toBeNull();
      });
      await app.request(`/api/devices/relay/job/${ANIMATOR_CLI_KIND}/${openBuildJob!.id}/fail`, {
        method: "POST",
        headers: { authorization: `Bearer ${macCliOnly.token}`, "content-type": "application/json" },
        body: JSON.stringify({ error: "Build syntax failed" }),
      });
      const openHttp = await openPromise;
      expect(openHttp.status).toBe(409);
      expect(((await openHttp.json()) as { error: string }).error).toContain("Build syntax failed");

      // Build project so we can test concurrent render 409 + cutaway MP4 upload + mid-relay delete
      const fakeInfo = {
        compName: "Relay Edge Cases",
        width: 1080,
        height: 1920,
        fps: 30,
        duration: 2,
        layers: [],
      };
      const buildPromise = call("relay2", "POST", `/api/animator/${item.id}/build`, { script: "// ok", preview: false });
      let buildJob: { id: number } | null = null;
      await vi.waitFor(async () => {
        const res = await claim(macCliOnly.token, [ANIMATOR_CLI_KIND]);
        if (res.job) buildJob = res.job;
        expect(buildJob).not.toBeNull();
      });
      await app.request(`/api/devices/relay/job/${ANIMATOR_CLI_KIND}/${buildJob!.id}`, {
        method: "POST",
        headers: { authorization: `Bearer ${macCliOnly.token}`, "content-type": "application/json" },
        body: JSON.stringify({ info: fakeInfo, output: "ok", projectBase64: Buffer.from("PROJ").toString("base64") }),
      });
      expect((await buildPromise).status).toBe(200);

      // Start a cutaway render; concurrent render AND concurrent patch must both get 409
      const render1 = call("relay2", "POST", `/api/animator/${item.id}/render`, { mode: "cutaway", fileToReview: false });
      let renderJob1: { id: number } | null = null;
      await vi.waitFor(async () => {
        const res = await claim(macCliOnly.token, [ANIMATOR_CLI_KIND]);
        if (res.job) renderJob1 = res.job;
        expect(renderJob1).not.toBeNull();
      });
      const dupRender = await call("relay2", "POST", `/api/animator/${item.id}/render`, { mode: "cutaway" });
      expect(dupRender.status).toBe(409);
      const dupPatch = await call("relay2", "POST", `/api/animator/${item.id}/patch`, { edits: [{ layer: "Title", prop: "Opacity", value: 50 }] });
      expect(dupPatch.status).toBe(409);

      // Upload valid cutaway MP4 and complete render1
      const mp4Up = await app.request(`/api/devices/relay/job/${ANIMATOR_CLI_KIND}/${renderJob1!.id}/file?name=clip.mp4`, {
        method: "POST",
        headers: { authorization: `Bearer ${macCliOnly.token}`, "content-type": "video/mp4" },
        body: FAKE_MP4,
      });
      expect(mp4Up.status).toBe(200);
      await app.request(`/api/devices/relay/job/${ANIMATOR_CLI_KIND}/${renderJob1!.id}`, {
        method: "POST",
        headers: { authorization: `Bearer ${macCliOnly.token}`, "content-type": "application/json" },
        body: JSON.stringify({ info: fakeInfo, bytes: FAKE_MP4.length }),
      });
      expect((await render1).status).toBe(200);

      // Re-render whose Mac answer skips /file upload must fail (never silently reuse the older clip on disk)
      const renderNoUpload = call("relay2", "POST", `/api/animator/${item.id}/render`, { mode: "cutaway" });
      let renderJobNoUp: { id: number } | null = null;
      await vi.waitFor(async () => {
        const res = await claim(macCliOnly.token, [ANIMATOR_CLI_KIND]);
        if (res.job) renderJobNoUp = res.job;
        expect(renderJobNoUp).not.toBeNull();
      });
      await app.request(`/api/devices/relay/job/${ANIMATOR_CLI_KIND}/${renderJobNoUp!.id}`, {
        method: "POST",
        headers: { authorization: `Bearer ${macCliOnly.token}`, "content-type": "application/json" },
        body: JSON.stringify({ info: fakeInfo, bytes: FAKE_MP4.length }),
      });
      expect((await renderNoUpload).status).toBe(400);

      // Re-render that uploads a clip and then fails before answer preserves the earlier good clip untouched
      const renderFailAfterUp = call("relay2", "POST", `/api/animator/${item.id}/render`, { mode: "cutaway" });
      let renderJobFailUp: { id: number } | null = null;
      await vi.waitFor(async () => {
        const res = await claim(macCliOnly.token, [ANIMATOR_CLI_KIND]);
        if (res.job) renderJobFailUp = res.job;
        expect(renderJobFailUp).not.toBeNull();
      });
      const newMp4 = Buffer.concat([FAKE_MP4, Buffer.from("NEWDATA")]);
      const up2 = await app.request(`/api/devices/relay/job/${ANIMATOR_CLI_KIND}/${renderJobFailUp!.id}/file?name=clip.mp4`, {
        method: "POST",
        headers: { authorization: `Bearer ${macCliOnly.token}`, "content-type": "video/mp4" },
        body: newMp4,
      });
      expect(up2.status).toBe(200);
      await app.request(`/api/devices/relay/job/${ANIMATOR_CLI_KIND}/${renderJobFailUp!.id}/fail`, {
        method: "POST",
        headers: { authorization: `Bearer ${macCliOnly.token}`, "content-type": "application/json" },
        body: JSON.stringify({ error: "Preview failed after upload" }),
      });
      expect((await renderFailAfterUp).status).toBe(400);
      const preservedClip = Buffer.from(await (await call("relay2", "GET", `/api/animator/${item.id}/clip`)).arrayBuffer());
      expect(preservedClip.equals(FAKE_MP4)).toBe(true);

      // Negative-only preview timestamps are dropped so Mac uses the 3 default timestamps
      const pvNeg = call("relay2", "POST", `/api/animator/${item.id}/preview`, { times: [-1, -0.25] });
      let pvJob: { id: number; options?: Record<string, string> } | null = null;
      await vi.waitFor(async () => {
        const res = await claim(macCliOnly.token, [ANIMATOR_CLI_KIND]);
        if (res.job) pvJob = res.job as typeof pvJob;
        expect(pvJob).not.toBeNull();
      });
      const pvPayload = JSON.parse(pvJob!.options?.payload ?? "{}") as { times?: number[] };
      expect(pvPayload.times).toBeUndefined();
      await app.request(`/api/devices/relay/job/${ANIMATOR_CLI_KIND}/${pvJob!.id}`, {
        method: "POST",
        headers: { authorization: `Bearer ${macCliOnly.token}`, "content-type": "application/json" },
        body: JSON.stringify({ info: fakeInfo, frames: [{ time: 0.3, label: "t=0.30s", jpegBase64: FAKE_PNG.toString("base64") }] }),
      });
      expect((await pvNeg).status).toBe(200);

      // Start another render, then DELETE /:id mid-relay -> cancels ask & never resurrects folder
      const render2 = call("relay2", "POST", `/api/animator/${item.id}/render`, { mode: "cutaway" });
      let renderJob2: { id: number } | null = null;
      await vi.waitFor(async () => {
        const res = await claim(macCliOnly.token, [ANIMATOR_CLI_KIND]);
        if (res.job) renderJob2 = res.job;
        expect(renderJob2).not.toBeNull();
      });
      expect((await call("relay2", "DELETE", `/api/animator/${item.id}`)).status).toBe(200);
      expect((await render2).status).toBe(400);

      const lateUpload = await app.request(`/api/devices/relay/job/${ANIMATOR_CLI_KIND}/${renderJob2!.id}/file?name=clip.mp4`, {
        method: "POST",
        headers: { authorization: `Bearer ${macCliOnly.token}`, "content-type": "video/mp4" },
        body: FAKE_MP4,
      });
      expect(lateUpload.status).toBe(404);
      expect(existsSync(animatorItemDir("relay2", item.id))).toBe(false);
    } finally {
      if (prevServer === undefined) delete process.env.CT_SERVER;
      else process.env.CT_SERVER = prevServer;
      resetEffectCraftCache();
    }
  });

  it("allows workspace teammates to GET and PATCH a linked animation while returning 404 to outsiders", async () => {
    const { createEdit } = await import("./editor/store");
    const { homeOf } = await import("./library/access");
    const { createWorkspace, addMember } = await import("./lib/workspaces");

    await login("team_a");
    await login("team_b");
    await login("outsider_c");

    const projRes = await call("team_a", "POST", "/api/workshop/projects", { name: "Shared Studio Project" });
    expect(projRes.status).toBe(201);
    const { id: projectId } = (await projRes.json()) as { id: string };

    const ws = createWorkspace("team_a", "Shared Studio", { plan: "team" });
    addMember(ws, "team_b", { rbacRole: "editor", workspaces: [projectId] });

    const edit = await createEdit("team_a", { name: "Shared Cut" }, false, projectId, homeOf("team_a"));
    expect(edit).toBeTruthy();

    const created = await call("team_a", "POST", "/api/animator", {
      name: "Shared Lower Third",
      text: "Hello Team",
      linkedEdit: { editId: edit!.id, draft: "v1" },
    });
    expect(created.status).toBe(201);
    const { item } = (await created.json()) as { item: { id: string; name: string } };

    // Teammate B in the same workspace can GET and PATCH the linked animation
    const bGet = await call("team_b", "GET", `/api/animator/${item.id}`);
    expect(bGet.status).toBe(200);
    expect(((await bGet.json()) as { item: { id: string } }).item.id).toBe(item.id);

    const bPatch = await call("team_b", "PATCH", `/api/animator/${item.id}`, { name: "Updated By Teammate B" });
    expect(bPatch.status).toBe(200);
    expect(((await bPatch.json()) as { item: { name: string } }).item.name).toBe("Updated By Teammate B");

    // Teammate B must NOT be allowed to reassign or clear meta.linkedEdit (would hijack ownership/access)
    const teamBPrivateEdit = await createEdit("team_b", { name: "Teammate B Private Cut" }, false, undefined, homeOf("team_b"));
    expect(teamBPrivateEdit).toBeTruthy();
    expect(
      (
        await call("team_b", "PATCH", `/api/animator/${item.id}`, {
          linkedEdit: { editId: teamBPrivateEdit!.id, draft: "v1" },
        })
      ).status,
    ).toBe(403);
    expect((await call("team_b", "PATCH", `/api/animator/${item.id}`, { linkedEdit: null })).status).toBe(403);

    // a teammate who only views the workspace may not link their animation to its edit (their own brand, where they may
    // make animations, is the active one: a view-only brand would refuse every write before the link is checked)
    await login("team_d");
    expect((await call("team_d", "POST", "/api/workshop/projects", { name: "Viewer Own Brand" })).status).toBe(201);
    addMember(ws, "team_d", { rbacRole: "viewer", workspaces: [projectId] });
    const plain = await call("team_d", "POST", "/api/animator", { name: "Viewer Plain", text: "Hi" });
    expect(plain.status).toBe(201);
    expect(
      (await call("team_d", "POST", "/api/animator", { name: "Viewer Linked", text: "Hi", linkedEdit: { editId: edit!.id, draft: "v1" } })).status,
    ).toBe(403);

    // Unrelated user C outside the workspace gets 404 on GET and PATCH
    expect((await call("outsider_c", "GET", `/api/animator/${item.id}`)).status).toBe(404);
    expect((await call("outsider_c", "PATCH", `/api/animator/${item.id}`, { name: "Blocked" })).status).toBe(404);

    // reviseAnimatorFromSymbolic rejects unlinked animations owned by edit.createdBy and hidden-clip edits
    const { reviseAnimatorFromSymbolic } = await import("./animator");
    const { libraryDb } = await import("./library/db");
    const unlinkedRes = await call("team_a", "POST", "/api/animator", { name: "Private Unlinked", text: "Secret" });
    expect(unlinkedRes.status).toBe(201);
    const { item: unlinkedItem } = (await unlinkedRes.json()) as { item: { id: string } };
    await expect(
      reviseAnimatorFromSymbolic("team_b", unlinkedItem.id, "change text", edit!.id, "v1"),
    ).rejects.toThrow(/was not found/i);

    // Create a clip in a library that team_b cannot read (different workspace), attach to shared edit -> editRole passes, seesEdit fails
    const hiddenLibId = "lib_hidden_anim_test";
    const hiddenAssetId = "ast_hidden_anim_test";
    const hiddenVerId = "ver_hidden_anim_test";
    libraryDb().exec(`
      INSERT INTO libraries (id, workspace_id, name, storage_kind, settings, created_at) VALUES ('${hiddenLibId}', 'outsider_c', 'Hidden', 'local', '{"upload":"all"}', 0);
      INSERT INTO assets (id, library_id, kind, title, created_by, created_at, trashed_at) VALUES ('${hiddenAssetId}', '${hiddenLibId}', 'video', 'Hidden Clip', 'outsider_c', 0, NULL);
      INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES ('${hiddenVerId}', '${hiddenAssetId}', 1, 'k_hidden', 1, 'sha_hidden', 'ready', 'outsider_c', 0);
    `);
    const { saveEdit } = await import("./editor/store");
    const hiddenEdit = await createEdit("team_a", { name: "Hidden Clip Edit" }, false, projectId, homeOf("team_a"));
    expect(hiddenEdit).toBeTruthy();
    await saveEdit({ ...hiddenEdit!, sources: [hiddenVerId] });
    const linkedHiddenRes = await call("team_a", "POST", "/api/animator", {
      name: "Hidden Linked",
      text: "Hello",
      linkedEdit: { editId: hiddenEdit!.id, draft: "v1" },
    });
    expect(linkedHiddenRes.status).toBe(201);
    const { item: linkedHiddenItem } = (await linkedHiddenRes.json()) as { item: { id: string } };
    await expect(
      reviseAnimatorFromSymbolic("team_b", linkedHiddenItem.id, "change text", hiddenEdit!.id, "v1"),
    ).rejects.toThrow(/permission to revise/i);
  });
});

