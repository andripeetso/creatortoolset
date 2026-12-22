import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dataDir = mkdtempSync(path.join(scratch, "ws-finals-describe-"));
process.env.DATA_DIR = dataDir;
process.env.LIBRARY_DISK_RESERVE_GB = "0";
process.env.ANTHROPIC_API_KEY = "test-key";

vi.mock("./ai-complete", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ai-complete")>()),
  streamWithFallback: vi.fn(),
  completeWithFallback: vi.fn(),
}));
vi.mock("./lib/sync", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lib/sync")>()),
  announce: vi.fn(),
}));
vi.mock("./lib/devices", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lib/devices")>()),
  isOnline: () => true,
}));

const { Hono } = await import("hono");
const { workshopApp, workshopLibraryApp } = await import("./workshop");
const { streamWithFallback, completeWithFallback } = await import("./ai-complete");
const { createUser, setOff, setRead } = await import("./users");
const { libraryDb } = await import("./library/db");
const { ensureLibrary } = await import("./library/access");
const { saveSettings } = await import("./lib/providers");
const { syncFinalsItemDescription } = await import("./library/finals");
const { saveMyKey } = await import("./my-keys");
const { pairDevice } = await import("./lib/devices");
const { emitEvent } = await import("./lib/events");

const mockedStream = vi.mocked(streamWithFallback);
const mockedComplete = vi.mocked(completeWithFallback);

createUser("alice", "password1", { role: "admin" });
createUser("bob", "password1", { role: "admin" });
setRead(createUser("carol", "password1", { role: "user" }), ["workshop"]);
setOff(createUser("dave", "password1", { role: "user" }), ["workshop"]);
saveMyKey("carol", "ANTHROPIC_API_KEY", "sk-ant-test");
saveMyKey("dave", "ANTHROPIC_API_KEY", "sk-ant-test");

const aliceMac = pairDevice("alice", "Alice's Mac").device;
const bobMac = pairDevice("bob", "Bob's Mac").device;
await saveSettings({
  instances: [
    { id: "claude-alice", driver: "claude", name: "Claude Alice", enabled: true, device: aliceMac.id },
    { id: "claude-bob", driver: "claude", name: "Claude Bob", enabled: true, device: bobMac.id },
  ],
  default: { instance: "claude-alice", model: "claude-opus-5-5", effort: "recommended" },
  jobs: {},
});

type TestUser = { username: string; role: "admin" | "user"; cloud: boolean; off: string[]; read?: string[] };
let activeUser: TestUser = { username: "alice", role: "admin", cloud: true, off: [] };

const app = new Hono<{ Variables: { user: TestUser } }>();
app.use("*", async (c, next) => {
  c.set("user", activeUser);
  await next();
});
app.route("/api/workshop", workshopApp as never);
app.route("/api/library", workshopLibraryApp as never);

const call = (user: TestUser, method: string, url: string, body?: unknown) => {
  activeUser = user;
  return app.request(url, {
    method,
    headers: { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
};

let seq = 0;
const uuid = () => `bbbbbbbb-0000-4000-8000-${String(++seq).padStart(12, "0")}`;

function seedSession(owner: string, title: string, captions: Record<string, { text: string; label?: string; author: "ai" | "user"; at: number }> = {}) {
  const sessionId = uuid();
  const docId = uuid();
  const sdir = path.join(dataDir, "workshop", "sessions", sessionId);
  mkdirSync(path.join(sdir, "docs"), { recursive: true });
  writeFileSync(
    path.join(sdir, "meta.json"),
    JSON.stringify({ id: sessionId, owner, title, query: "", sources: [], drafts: [], status: "toPost", createdAt: 1, updatedAt: 1 }),
  );
  writeFileSync(
    path.join(sdir, "docs", `${docId}.json`),
    JSON.stringify({
      id: docId,
      sessionId,
      kind: "reel",
      title,
      frameworkIds: [],
      versions: [],
      nextBlock: 2,
      nextVersion: 1,
      createdAt: 1,
      updatedAt: 2,
      blocks: [{ id: "b1", text: `Script body for ${title}`, author: "ai", at: 1 }],
      captions,
    }),
  );
  writeFileSync(path.join(sdir, "chat.json"), JSON.stringify({ messages: [] }));
  return { sessionId, docId, docPath: path.join(sdir, "docs", `${docId}.json`) };
}

async function seedCorePiece(opts: {
  owner: string;
  pieceId: string;
  label: string;
  workshopSession?: string | null;
  workshopDoc?: string | null;
  items: Array<{ id: string; label: string; postDescription?: string | null }>;
}) {
  const libraryId = (await ensureLibrary(opts.owner))!;
  const d = libraryDb();
  d.prepare(
    "INSERT INTO pieces (id, library_id, label, created_by, created_at, workshop_session, workshop_doc) VALUES (?, ?, ?, ?, 0, ?, ?)",
  ).run(opts.pieceId, libraryId, opts.label, opts.owner, opts.workshopSession ?? null, opts.workshopDoc ?? null);
  opts.items.forEach((it, idx) => {
    const assetId = `ast_${it.id}`;
    const verId = `ver_${it.id}`;
    d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES (?, ?, 'video', ?, ?, ?, 0)").run(
      assetId,
      libraryId,
      `${it.label}.mp4`,
      verId,
      opts.owner,
    );
    d.prepare(
      "INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, mime, state, created_by, created_at) VALUES (?, ?, 1, 'k', 1, 'x', 'video/mp4', 'ready', ?, 0)",
    ).run(verId, assetId, opts.owner);
    d.prepare("INSERT INTO piece_items (id, piece_id, version_id, position, label, post_description) VALUES (?, ?, ?, ?, ?, ?)").run(
      it.id,
      opts.pieceId,
      verId,
      idx + 1,
      it.label,
      it.postDescription ?? null,
    );
  });
}

async function waitForDescribeDone(user: TestUser, pieceId: string) {
  for (let i = 0; i < 60; i++) {
    const res = await call(user, "GET", `/api/library/finals/${pieceId}/describe`);
    const st = (await res.json()) as { status: string; targets: string[]; completed: string[]; error?: string; sessionId?: string };
    if (st.status !== "running") return st;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for describe job on ${pieceId}`);
}

afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

beforeEach(() => {
  mockedStream.mockReset();
  mockedComplete.mockReset();
  let n = 0;
  const nextJson = () => {
    const i = ++n;
    return JSON.stringify({
      reply: `Wrote description ${i}`,
      edits: [{ op: "set_caption", text: `Generated caption #${i}` }],
    });
  };
  mockedStream.mockImplementation((async (_s: string, _u: string, _sig: AbortSignal | undefined, parse: (t: string) => unknown) => ({
    result: parse(nextJson()),
    provider: "Claude (Mac)",
  })) as never);
  mockedComplete.mockImplementation((async (_s: string, _u: string, _sig: AbortSignal | undefined, parse: (t: string) => unknown) =>
    parse(nextJson())) as never);
});

describe("Finals & Workshop multi-version describe routes", () => {
  const alice: TestUser = { username: "alice", role: "admin", cloud: true, off: [] };
  const bob: TestUser = { username: "bob", role: "admin", cloud: true, off: [] };
  const carolReadOnly: TestUser = { username: "carol", role: "user", cloud: true, off: [], read: ["workshop"] };
  const daveWorkshopOff: TestUser = { username: "dave", role: "user", cloud: true, off: ["workshop"] };

  it("accepts both string and object versionKeys on plug-in studio pieces and writes per-version captions", async () => {
    const s = seedSession("alice", "Studio Piece");
    const res1 = await call(alice, "POST", "/api/library/finals/studio-11/describe", {
      all: true,
      sessionId: s.sessionId,
      docId: s.docId,
      versionKeys: ["101", { key: "102", label: "Hook B" }],
    });
    expect(res1.status).toBe(202);
    const body1 = (await res1.json()) as { targets: string[] };
    expect(body1.targets).toEqual(["101", "102"]);

    const done = await waitForDescribeDone(alice, "studio-11");
    expect(done.status).toBe("done");
    expect(done.completed).toEqual(["101", "102"]);

    const doc = JSON.parse(readFileSync(s.docPath, "utf8")) as {
      caption?: { text: string };
      captions?: Record<string, { text: string }>;
    };
    expect(doc.caption).toBeUndefined();
    expect(doc.captions?.["101"]?.text).toContain("Generated caption");
    expect(doc.captions?.["102"]?.text).toContain("Generated caption");
  });

  it("enforces Content Workshop off/read-only gates on both studio and core linked Finals pieces", async () => {
    const sCarol = seedSession("carol", "Carol Gated Session");
    const sDave = seedSession("dave", "Dave Gated Session");

    // Studio piece cannot mutate Workshop when Workshop is read-only or off
    const rRead = await call(carolReadOnly, "POST", "/api/library/finals/studio-gated/describe", {
      all: true,
      sessionId: sCarol.sessionId,
      versionKeys: ["201"],
    });
    expect(rRead.status).toBe(403);
    const rOff = await call(daveWorkshopOff, "POST", "/api/library/finals/studio-gated/describe", {
      all: true,
      sessionId: sDave.sessionId,
      versionKeys: ["201"],
    });
    expect(rOff.status).toBe(403);

    // Core piece falls back to standalone Finals description without mutating the linked Workshop session
    await seedCorePiece({
      owner: "carol",
      pieceId: "pce_gated",
      label: "Carol Gated Session",
      workshopSession: sCarol.sessionId,
      workshopDoc: sCarol.docId,
      items: [{ id: "pci_gated_1", label: "v1" }],
    });
    const rCore = await call(carolReadOnly, "POST", "/api/library/finals/pce_gated/describe", {
      versionKey: "pci_gated_1",
    });
    expect(rCore.status).toBe(202);
    const bodyCore = (await rCore.json()) as { sessionId?: string };
    expect(bodyCore.sessionId).toBeUndefined();

    const done = await waitForDescribeDone(carolReadOnly, "pce_gated");
    expect(done.status).toBe("done");
    const doc = JSON.parse(readFileSync(sCarol.docPath, "utf8")) as { captions?: Record<string, { text: string }> };
    expect(doc.captions?.["pci_gated_1"]).toBeUndefined();
    const saved = libraryDb().prepare("SELECT post_description FROM piece_items WHERE id = ?").get("pci_gated_1") as { post_description: string | null };
    expect(saved.post_description).toContain("Generated caption");
  });

  it("isolates concurrent describe jobs per user when two users share the same studio piece id", async () => {
    const sAlice = seedSession("alice", "Alice Shared Id");
    const sBob = seedSession("bob", "Bob Shared Id");

    let releaseAlice!: () => void;
    const aliceGate = new Promise<void>((r) => {
      releaseAlice = r;
    });
    let firstCall = true;
    mockedStream.mockImplementation((async (_s: string, _u: string, _sig: AbortSignal | undefined, parse: (t: string) => unknown) => {
      if (firstCall) {
        firstCall = false;
        await aliceGate;
      }
      return {
        result: parse(JSON.stringify({ reply: "ok", edits: [{ op: "set_caption", text: "Isolated caption" }] })),
        provider: "Claude (Mac)",
      };
    }) as never);

    const rAlice = await call(alice, "POST", "/api/library/finals/11/describe", {
      all: true,
      sessionId: sAlice.sessionId,
      versionKeys: ["a1"],
    });
    expect(rAlice.status).toBe(202);

    const rBob = await call(bob, "POST", "/api/library/finals/11/describe", {
      all: true,
      sessionId: sBob.sessionId,
      versionKeys: ["b1"],
    });
    expect(rBob.status).toBe(202);

    // Alice's job is still running and visible to Alice, not overwritten by Bob
    const stAlice = (await (await call(alice, "GET", "/api/library/finals/11/describe")).json()) as { status: string; targets: string[] };
    expect(stAlice.status).toBe("running");
    expect(stAlice.targets).toEqual(["a1"]);

    releaseAlice();
    expect((await waitForDescribeDone(alice, "11")).status).toBe("done");
    expect((await waitForDescribeDone(bob, "11")).status).toBe("done");
  });

  it("uses the wide winner for a standalone YouTube description even when the first cut is vertical", async () => {
    await seedCorePiece({ owner: "alice", pieceId: "pce_film", label: "Standalone film",
      items: [{ id: "pci_short", label: "Trailer" }, { id: "pci_movie", label: "Feature" }] });
    const d = libraryDb();
    d.prepare("UPDATE piece_items SET winner = 1 WHERE id = 'pci_movie'").run();
    const probe = d.prepare("UPDATE asset_versions SET probe = ? WHERE id = ?");
    probe.run(JSON.stringify({ width: 1080, height: 1920 }), "ver_pci_short");
    probe.run(JSON.stringify({ width: 1920, height: 1080 }), "ver_pci_movie");
    const res = await call(alice, "POST", "/api/library/finals/pce_film/describe", { versionKey: "pci_movie" });
    expect(res.status).toBe(202);
    expect((await waitForDescribeDone(alice, "pce_film")).status).toBe("done");
    expect(mockedComplete.mock.calls[0]?.[1]).toContain("Deliverable: YouTube video script");
  });

  it("defaults to only the first version when all is false and no versionKey is given", async () => {
    await seedCorePiece({
      owner: "alice",
      pieceId: "pce_single",
      label: "UnlinkedMulti",
      items: [
        { id: "pci_s1", label: "v1" },
        { id: "pci_s2", label: "v2" },
      ],
    });
    const res = await call(alice, "POST", "/api/library/finals/pce_single/describe", { all: false });
    expect(res.status).toBe(202);
    const body = (await res.json()) as { targets: string[] };
    expect(body.targets).toEqual(["pci_s1"]);
    expect((await waitForDescribeDone(alice, "pce_single")).status).toBe("done");
  });

  it("a linked carousel is one post: describing writes the main description once and slide edits land there", async () => {
    const s = seedSession("alice", "Slides");
    await seedCorePiece({
      owner: "alice",
      pieceId: "pce_car",
      label: "Slides",
      workshopSession: s.sessionId,
      workshopDoc: s.docId,
      items: [
        { id: "pci_c1", label: "01" },
        { id: "pci_c2", label: "02" },
      ],
    });
    libraryDb().prepare("UPDATE pieces SET kind = 'carousel' WHERE id = 'pce_car'").run();
    const res = await call(alice, "POST", "/api/library/finals/pce_car/describe", { all: true });
    expect(((await res.json()) as { targets: string[] }).targets).toEqual(["pci_c1"]);
    expect((await waitForDescribeDone(alice, "pce_car")).status).toBe("done");
    const read = () => JSON.parse(readFileSync(s.docPath, "utf8")) as { caption?: { text: string }; captions?: Record<string, unknown> };
    expect(read().caption?.text).toContain("Generated caption");
    expect(Object.keys(read().captions ?? {})).toEqual([]);

    emitEvent("finals.caption.changed", { sessionId: s.sessionId, docId: s.docId, itemId: "pci_c2", owner: "alice", text: "Typed in Finals" });
    for (let i = 0; i < 50 && read().caption?.text !== "Typed in Finals"; i++) await new Promise((r) => setTimeout(r, 20));
    expect(read().caption?.text).toBe("Typed in Finals");
    expect(Object.keys(read().captions ?? {})).toEqual([]);
  });

  it("auto-links Unicode piece titles to matching Workshop sessions and returns true on idempotent syncFinalsItemDescription", async () => {
    const s = seedSession("alice", "Töö ja rõõm");
    await seedCorePiece({
      owner: "alice",
      pieceId: "pce_uni",
      label: "Töö_ja_rõõm_v1",
      items: [{ id: "pci_uni_1", label: "Töö_ja_rõõm_v1" }],
    });
    // A title match with a Reel must not reset the type chosen in Finals.
    libraryDb().prepare("UPDATE pieces SET kind = 'youtube' WHERE id = 'pce_uni'").run();
    const res = await call(alice, "POST", "/api/library/finals/pce_uni/describe", { versionKey: "pci_uni_1" });
    expect(res.status).toBe(202);
    const body = (await res.json()) as { sessionId?: string };
    expect(body.sessionId).toBe(s.sessionId);

    expect(libraryDb().prepare("SELECT kind, workshop_session FROM pieces WHERE id = 'pce_uni'").get())
      .toEqual({ kind: "youtube", workshop_session: s.sessionId });
    const done = await waitForDescribeDone(alice, "pce_uni");
    expect(done.status).toBe("done");
    const doc = JSON.parse(readFileSync(s.docPath, "utf8")) as { captions?: Record<string, { text: string }> };
    expect(doc.captions?.["pci_uni_1"]?.text).toContain("Generated caption");

    // Re-syncing identical text returns true (not false) so standalone saves don't treat idempotent saves as errors
    const currentText = doc.captions!["pci_uni_1"]!.text;
    expect(await syncFinalsItemDescription("pci_uni_1", "alice", currentText)).toBe(true);
  });

  it("describes multiple custom version keys via POST /api/workshop/sessions/:id/docs/:docId/describe-versions", async () => {
    const s = seedSession("alice", "Multi Take");
    const res = await call(alice, "POST", `/api/workshop/sessions/${s.sessionId}/docs/${s.docId}/describe-versions`, {
      keys: ["v1", "v2"],
    });
    expect(res.status).toBe(202);
    const body = (await res.json()) as { keys: string[] };
    expect(body.keys).toEqual(["v1", "v2"]);

    for (let i = 0; i < 60; i++) {
      const doc = JSON.parse(readFileSync(s.docPath, "utf8")) as { captions?: Record<string, { text: string }> };
      if (doc.captions?.v1?.text && doc.captions?.v2?.text) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const finalDoc = JSON.parse(readFileSync(s.docPath, "utf8")) as { captions?: Record<string, { text: string }> };
    expect(finalDoc.captions?.v1?.text).toContain("Generated caption");
    expect(finalDoc.captions?.v2?.text).toContain("Generated caption");
  });

  it("retries Finals auto-describe automatically when a busy session finishes its active turn", async () => {
    const { describeLinkedVersions } = await import("./workshop");
    const prevAuto = process.env.FINALS_AUTO_DESCRIBE;
    process.env.FINALS_AUTO_DESCRIBE = "1";
    try {
      const s = seedSession("alice", "Busy Auto Describe");
      await seedCorePiece({
        owner: "alice",
        pieceId: "pce_busy_retry",
        label: "Busy Auto Describe",
        workshopSession: s.sessionId,
        workshopDoc: s.docId,
        items: [{ id: "pci_busy_1", label: "v1" }],
      });

      let releaseBusyTurn!: () => void;
      const busyGate = new Promise<void>((r) => {
        releaseBusyTurn = r;
      });
      let enteredBusyTurn!: () => void;
      const busyEntered = new Promise<void>((r) => {
        enteredBusyTurn = r;
      });
      let calls = 0;
      mockedStream.mockImplementation((async (_s: string, _u: string, _sig: AbortSignal | undefined, parse: (t: string) => unknown) => {
        calls++;
        if (calls === 1) {
          enteredBusyTurn();
          await busyGate;
          return { result: parse(JSON.stringify({ reply: "User chat done", edits: [] })), provider: "Claude (Mac)" };
        }
        return {
          result: parse(JSON.stringify({ reply: "Auto caption done", edits: [{ op: "set_caption", text: "Retried auto caption" }] })),
          provider: "Claude (Mac)",
        };
      }) as never);

      // Start an active chat turn on the session so it is busy
      const chatRes = await call(alice, "POST", `/api/workshop/sessions/${s.sessionId}/chat`, {
        docId: s.docId,
        text: "Tighten the hook",
      });
      expect(chatRes.status).toBe(202);
      await busyEntered;

      // Finals auto-describe runs while the session is busy and records it as pending
      await describeLinkedVersions(s.sessionId);
      const midDoc = JSON.parse(readFileSync(s.docPath, "utf8")) as { captions?: Record<string, { text: string }> };
      expect(midDoc.captions?.pci_busy_1).toBeUndefined();

      // Finish the blocking turn: pending Finals auto-describe must retry automatically with no new library.changed event
      releaseBusyTurn();
      for (let i = 0; i < 80; i++) {
        const doc = JSON.parse(readFileSync(s.docPath, "utf8")) as { captions?: Record<string, { text: string }> };
        const askedNow = libraryDb().prepare("SELECT describe_asked_at AS t FROM piece_items WHERE id = 'pci_busy_1'").get() as { t: number | null };
        if (doc.captions?.pci_busy_1?.text && askedNow?.t) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const afterDoc = JSON.parse(readFileSync(s.docPath, "utf8")) as { captions?: Record<string, { text: string }> };
      expect(afterDoc.captions?.pci_busy_1?.text).toBe("Retried auto caption");
      const asked = libraryDb().prepare("SELECT describe_asked_at AS t FROM piece_items WHERE id = 'pci_busy_1'").get() as { t: number | null };
      expect(asked.t).toBeGreaterThan(0);
    } finally {
      if (prevAuto === undefined) delete process.env.FINALS_AUTO_DESCRIBE;
      else process.env.FINALS_AUTO_DESCRIBE = prevAuto;
    }
  });
});
