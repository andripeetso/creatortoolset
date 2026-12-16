import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Design } from "../contracts/design";
import type { Piece } from "../contracts/library";
import { designerArchive, slidePng } from "./lib/designer-fixture";

const dataDir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "designs-finals-"));
process.env.DATA_DIR = dataDir;
process.env.APP_SECRET = "designs-finals-test-secret";

const { createUser, setOff } = await import("./users");
const app = (await import("./boot")).default;

const ana = createUser("ana", "password1");
createUser("nico", "password1");
const viewer = createUser("viewer", "password1", { role: "user" });
setOff(viewer, ["media"]);

const json = (body: unknown, extra: Record<string, string> = {}) => ({ headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
const cookieOf = async (username: string) =>
  (await app.request("/api/auth/login", { method: "POST", ...json({ username, password: "password1" }) })).headers.get("set-cookie")!.split(";")[0]!;

const anaCookie = await cookieOf("ana");
const nicoCookie = await cookieOf("nico");
const viewerCookie = await cookieOf("viewer");

function validMp4(ms = 4000): Buffer {
  const box = (kind: string, body = Buffer.alloc(8)) => Buffer.concat([Buffer.from([0, 0, 0, body.length + 8]), Buffer.from(kind, "latin1"), body]);
  const header = Buffer.alloc(20);
  header.writeUInt32BE(1000, 12);
  header.writeUInt32BE(ms, 16);
  return Buffer.concat([box("ftyp"), box("moov", box("mvhd", header)), box("mdat", Buffer.alloc(40, 7))]);
}

async function createCarouselDesign(opts: {
  session?: string;
  doc?: string;
  uploadVideo?: boolean;
  videoSize?: [number, number];
} = {}) {
  const created = (await (await app.request("/api/designs", {
    method: "POST",
    ...json({
      name: "Tiny Acrobatics Balance",
      kind: "carousel",
      format: "portrait",
      ...(opts.session && opts.doc ? { session: opts.session, doc: opts.doc } : { blank: true }),
    }, { cookie: anaCookie }),
  })).json()) as Design;

  const bytes = await designerArchive({
    pages: [1],
    nodes: {
      1: { id: 1, type: "page", children: [10, 20] },
      10: { id: 10, type: "section", name: "Style 1 — Classic", children: [11, 12], transform: [1, 0, 0, 1, 0, 0] },
      11: { id: 11, type: "frame", name: "Slide 1 — Hook", transform: [1, 0, 0, 1, 0, 0] },
      12: { id: 12, type: "frame", name: "Slide 2 — Clip", transform: [1, 0, 0, 1, 1200, 0] },
      20: { id: 20, type: "section", name: "Style 2 — Bold", children: [21], transform: [1, 0, 0, 1, 0, 1600] },
      21: { id: 21, type: "frame", name: "Alt Cover", transform: [1, 0, 0, 1, 0, 0] },
    },
  });

  const saved = (await (await app.request(`/api/designs/${created.id}/native?since=0&source=${created.updatedAt}`, {
    method: "PUT",
    headers: { cookie: anaCookie, "content-type": "application/octet-stream" },
    body: new Uint8Array(bytes),
  })).json()) as Design;

  const rev = saved.native!.revision!;
  const [vw, vh] = opts.videoSize ?? [1080, 1350];
  const put = (url: string, data: Buffer) =>
    app.request(url, { method: "PUT", headers: { cookie: anaCookie, "content-type": "application/octet-stream" }, body: new Uint8Array(data) });

  // Frame 0: still PNG, Frame 1: moving slide (ms=4000), Frame 2: still PNG in Style 2
  expect((await put(`/api/designs/${created.id}/native/frames/0?revision=${rev}`, slidePng(1080, 1350))).status).toBe(200);
  expect((await put(`/api/designs/${created.id}/native/frames/1?revision=${rev}&ms=4000`, slidePng(vw, vh))).status).toBe(200);
  expect((await put(`/api/designs/${created.id}/native/frames/2?revision=${rev}`, slidePng(1080, 1350))).status).toBe(200);
  if (opts.uploadVideo !== false) {
    expect((await put(`/api/designs/${created.id}/native/frames/1/video?revision=${rev}`, validMp4(4000))).status).toBe(200);
  }

  return (await (await app.request(`/api/designs/${created.id}`, { headers: { cookie: anaCookie } })).json()) as Design;
}

describe("POST /api/designs/:id/finals", () => {
  it("sends a mixed PNG + MP4 carousel section to Finals with kind carousel, thumbnails for both still and video slides, and auto-links Workshop", async () => {
    const session = (await (await app.request("/api/workshop/sessions", {
      method: "POST",
      ...json({ title: "Tiny Acrobatics Balance" }, { cookie: anaCookie }),
    })).json()) as { id: string };
    const docs = (await (await app.request(`/api/workshop/sessions/${session.id}/docs`, { headers: { cookie: anaCookie } })).json()) as Array<{ id: string; kind: string }>;
    const doc = docs.find((d) => d.kind !== "notes")!;
    expect((await app.request(`/api/workshop/sessions/${session.id}/docs/${doc.id}`, {
      method: "PATCH",
      ...json({ blocks: [{ id: "b1", text: "Slide 1 hook" }, { id: "b2", text: "Slide 2 clip" }] }, { cookie: anaCookie }),
    })).status).toBe(200);

    const design = await createCarouselDesign({ session: session.id, doc: doc.id });
    const res = await app.request(`/api/designs/${design.id}/finals`, {
      method: "POST",
      ...json({ section: "style 1 — classic", name: "Balance Carousel — Style 1" }, { cookie: anaCookie }),
    });
    expect(res.status).toBe(200);
    const out = (await res.json()) as {
      ok: true;
      pieceId: string;
      label: string;
      kind: string | null;
      libraryId: string;
      slides: number;
      waiting: number;
      linked: boolean;
      href: string;
      items: Array<{ index: number; frameId?: number; name: string; kind: string; versionId?: string | null }>;
    };

    expect(out).toMatchObject({
      ok: true,
      label: "Balance Carousel — Style 1",
      kind: "carousel",
      slides: 2,
      waiting: 0,
      linked: true,
      href: `/finals/${out.pieceId}`,
    });
    expect(out.items.map((i) => [i.index, i.frameId, i.name, i.kind])).toEqual([
      [1, 11, "Slide 1 — Hook", "image"],
      [2, 12, "Slide 2 — Clip", "video"],
    ]);

    const piece = (await (await app.request(`/api/library/${out.libraryId}/pieces/${out.pieceId}`, { headers: { cookie: anaCookie } })).json()) as Piece;
    expect(piece.kind).toBe("carousel");
    expect(piece.items.map((i) => i.label)).toEqual(["Slide 1 — Hook", "Slide 2 — Clip"]);

    const { libraryDb } = await import("./library/db");
    const linkedRow = libraryDb().prepare("SELECT workshop_session, workshop_doc FROM pieces WHERE id = ?").get(out.pieceId) as { workshop_session: string | null; workshop_doc: string | null };
    expect(linkedRow).toEqual({ workshop_session: session.id, workshop_doc: doc.id });

    // Both the still image slide and the MP4 slide (via attached PNG poster) serve a working /thumb image
    for (const item of piece.items) {
      expect(item.versionId).toBeTruthy();
      const thumb = await app.request(`/api/library/media/${item.versionId}/thumb`, { headers: { cookie: anaCookie } });
      expect(thumb.status).toBe(200);
      expect(thumb.headers.get("content-type")).toBe("image/png");
      expect((await thumb.arrayBuffer()).byteLength).toBeGreaterThan(20);
    }
  });

  it("refuses unexported moving slides unless posters: true, and supports explicit frame IDs and stale-save checks", async () => {
    const design = await createCarouselDesign({ uploadVideo: false });

    const missingVideo = await app.request(`/api/designs/${design.id}/finals`, {
      method: "POST",
      ...json({ section: "Style 1 — Classic" }, { cookie: anaCookie }),
    });
    expect(missingVideo.status).toBe(409);
    expect(((await missingVideo.json()) as { error: string }).error).toContain("has video or motion that has not been exported yet");

    const stale = await app.request(`/api/designs/${design.id}/finals`, {
      method: "POST",
      ...json({ at: design.native!.at - 1, posters: true }, { cookie: anaCookie }),
    });
    expect(stale.status).toBe(409);

    const postersRes = await app.request(`/api/designs/${design.id}/finals`, {
      method: "POST",
      ...json({ frames: [11, 12], posters: true, name: "Still Posters Only" }, { cookie: anaCookie }),
    });
    expect(postersRes.status).toBe(200);
    const out = (await postersRes.json()) as { slides: number; kind: string; items: Array<{ kind: string; frameId: number }> };
    expect(out.slides).toBe(2);
    expect(out.kind).toBe("carousel");
    expect(out.items.map((i) => [i.frameId, i.kind])).toEqual([
      [11, "image"],
      [12, "image"],
    ]);
  });

  it("enforces HD check on video slides before creating a piece, and respects Finals permission and ownership", async () => {
    const lowRes = await createCarouselDesign({ videoSize: [640, 800] });
    const refused = await app.request(`/api/designs/${lowRes.id}/finals`, {
      method: "POST",
      ...json({ section: "Style 1 — Classic" }, { cookie: anaCookie }),
    });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toContain("1080");

    // Another account cannot send ana's design
    const other = await app.request(`/api/designs/${lowRes.id}/finals`, {
      method: "POST",
      ...json({ frames: [21] }, { cookie: nicoCookie }),
    });
    expect(other.status).toBe(404);

    // An account with finals turned off gets 403
    const viewerDesign = (await (await app.request("/api/designs", {
      method: "POST",
      ...json({ name: "Viewer design", format: "square", blank: true }, { cookie: viewerCookie }),
    })).json()) as Design;
    const forbidden = await app.request(`/api/designs/${viewerDesign.id}/finals`, {
      method: "POST",
      ...json({}, { cookie: viewerCookie }),
    });
    expect(forbidden.status).toBe(403);
    expect(ana.username).toBe("ana");
  });

  it("creates separate pieces on re-send or second section, defaults label to shared section, and rejects bad/trashed/read-only pieceId", async () => {
    const design = await createCarouselDesign();

    // Sending section 1 without `name` defaults the label to the section name and returns pci_* item IDs
    const s1 = (await (await app.request(`/api/designs/${design.id}/finals`, {
      method: "POST",
      ...json({ section: "Style 1 — Classic" }, { cookie: anaCookie }),
    })).json()) as { pieceId: string; label: string; libraryId: string; items: Array<{ id?: string; name: string }> };
    expect(s1.label).toBe("Style 1 — Classic");
    expect(s1.items.every((i) => i.id?.startsWith("pci_"))).toBe(true);

    // Sending section 2 (and re-sending section 1) creates fresh pieces instead of merging into s1
    const s2 = (await (await app.request(`/api/designs/${design.id}/finals`, {
      method: "POST",
      ...json({ section: "Style 2 — Bold" }, { cookie: anaCookie }),
    })).json()) as { pieceId: string; label: string };
    expect(s2.label).toBe("Style 2 — Bold");
    expect(s2.pieceId).not.toBe(s1.pieceId);

    const s1Again = (await (await app.request(`/api/designs/${design.id}/finals`, {
      method: "POST",
      ...json({ section: "Style 1 — Classic" }, { cookie: anaCookie }),
    })).json()) as { pieceId: string; label: string };
    expect(s1Again.pieceId).not.toBe(s1.pieceId);

    const { libraryDb } = await import("./library/db");
    const db = libraryDb();
    const countBefore = (db.prepare("SELECT COUNT(*) AS n FROM pieces WHERE library_id = ?").get(s1.libraryId) as { n: number }).n;

    // Wrong pieceId → 404, no piece created
    const wrong = await app.request(`/api/designs/${design.id}/finals`, {
      method: "POST",
      ...json({ frames: [21], pieceId: "pce_does_not_exist" }, { cookie: anaCookie }),
    });
    expect(wrong.status).toBe(404);

    // Trashed pieceId → 404, no piece created
    db.prepare("UPDATE pieces SET trashed_at = ? WHERE id = ?").run(Date.now(), s2.pieceId);
    const trashed = await app.request(`/api/designs/${design.id}/finals`, {
      method: "POST",
      ...json({ frames: [21], pieceId: s2.pieceId }, { cookie: anaCookie }),
    });
    expect(trashed.status).toBe(404);

    // Read-only piece (contains an external item with version_id = NULL) → 409, untouched
    db.prepare("INSERT INTO piece_items (id, piece_id, version_id, external_ref, label, position) VALUES ('pci_ext_lock', ?, NULL, 'ext_1', 'External', 99)").run(s1.pieceId);
    const locked = await app.request(`/api/designs/${design.id}/finals`, {
      method: "POST",
      ...json({ frames: [21], pieceId: s1.pieceId }, { cookie: anaCookie }),
    });
    expect(locked.status).toBe(409);

    const countAfter = (db.prepare("SELECT COUNT(*) AS n FROM pieces WHERE library_id = ?").get(s1.libraryId) as { n: number }).n;
    expect(countAfter).toBe(countBefore);
  });

  it("persists Mac-generated thumbnails on queued output saves and lands slides into one Finals piece when offline", async () => {
    const design = await createCarouselDesign();
    const { libraryDb } = await import("./library/db");
    const { ensureLibrary } = await import("./library/access");
    const { deviceOf, pairDevice, setDeviceWork, touchDevice } = await import("./lib/devices");
    const { WORK_V } = await import("../contracts/work");
    const { changeStorage } = await import("./devices-storage");
    const { claimTask } = await import("./work/tasks");
    const { LIBRARY_SAVE_TASK } = await import("./work/tasks/library-save");
    const db = libraryDb();

    const lib = (await ensureLibrary("ana", ""))!;
    const mac = pairDevice("ana", "Ana Mac");
    await changeStorage("ana", (st) => {
      st.folders.push({
        id: "fld_fin",
        role: "library",
        name: "Final exports",
        origin: { host: mac.device.id, path: "/Users/ana/Exports" },
        make: true,
        createdAt: Date.now(),
        reach: {},
      });
    });
    db.prepare("UPDATE libraries SET settings = json_set(COALESCE(settings, '{}'), '$.finalsUpload', 'none', '$.setupAt', '2026-11-01T00:00:00.000Z') WHERE id = ?").run(lib);
    const prevServer = process.env.CT_SERVER;
    process.env.CT_SERVER = "server";
    try {
      const res = await app.request(`/api/designs/${design.id}/finals`, {
        method: "POST",
        ...json({ section: "Style 1 — Classic", name: "Offline Carousel" }, { cookie: anaCookie }),
      });
      expect(res.status).toBe(200);
      const out = (await res.json()) as { pieceId: string; slides: number; waiting: number; href: string };
      expect(out.waiting).toBe(2);
      expect(out.slides).toBe(0);
      expect(out.pieceId).toBeTruthy();
      expect(out.href).toBe(`/finals/${out.pieceId}`);

      // Simulate the Mac coming online and finishing the two queued library-save tasks with a valid JPEG thumb
      setDeviceWork(mac.device.id, { v: WORK_V, steps: [], tasks: [LIBRARY_SAVE_TASK] });
      touchDevice(mac.device.id);
      const onlineMac = deviceOf(mac.device.id)!;
      const tinyJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]).toString("base64");
      const versionIds: string[] = [];
      for (let i = 0; i < 2; i++) {
        const claimed = claimTask(onlineMac);
        expect(claimed?.task.kind).toBe(LIBRARY_SAVE_TASK);
        const quick = `${i + 1}`.repeat(64);
        const sha = `${i + 3}`.repeat(64);
        const doneRes = await app.request(`/api/devices/relay/work/task/${claimed!.task.id}/done`, {
          method: "POST",
          ...json(
            {
              result: {
                path: `/Users/ana/Exports/slide-${i + 1}.${i === 0 ? "png" : "mp4"}`,
                folder: "fld_fin",
                size: 1024 + i,
                quick,
                sha256: sha,
                width: 1080,
                height: 1350,
                ...(i === 1 ? { duration: 4, thumb: tinyJpeg } : {}),
              },
            },
            { authorization: `Bearer ${mac.token}`, "x-ct-claim": claimed!.task.claim },
          ),
        });
        expect(doneRes.status).toBe(200);
        expect(((await doneRes.json()) as { ok: boolean }).ok).toBe(true);
        const v = db.prepare("SELECT id FROM output_versions WHERE sha256 = ?").get(sha) as { id: string } | undefined;
        expect(v?.id).toBeTruthy();
        versionIds.push(v!.id);
      }

      // Both slides landed in the single pre-created Finals piece, and the video output has its stored JPEG thumbnail
      const piece = (await (await app.request(`/api/library/${lib}/pieces/${out.pieceId}`, { headers: { cookie: anaCookie } })).json()) as Piece;
      expect(piece.items).toHaveLength(2);
      const thumb = await app.request(`/api/library/media/${versionIds[1]}/thumb`, { headers: { cookie: anaCookie } });
      expect(thumb.status).toBe(200);
      expect(thumb.headers.get("content-type")).toBe("image/jpeg");
    } finally {
      if (prevServer === undefined) delete process.env.CT_SERVER;
      else process.env.CT_SERVER = prevServer;
      db.prepare("UPDATE libraries SET settings = json_set(COALESCE(settings, '{}'), '$.finalsUpload', 'originals') WHERE id = ?").run(lib);
    }
  });
});
