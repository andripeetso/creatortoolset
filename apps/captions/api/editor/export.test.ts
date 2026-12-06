import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Timeline } from "../../contracts/editor";

const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(path.join(scratch, "editor-export-"));
process.env.DATA_DIR = dir;
process.env.APP_SECRET = "editor-export-test-secret";

const { createUser, setOff } = await import("../users");
const app = (await import("../boot")).default;
// A loaded plug-in that replaces /api/editor answers the root itself, so these tests (which drive the built-in root) run only without one.
const rootReplaced = (await import("../lib/plugin")).pluginReplaces("/api/editor");
const { blobs, libraryDb } = await import("../library/db");
const { createEdit, editDir, saveDraft } = await import("./store");
const { frameDuration, time, toFcp7Xml, toFcpxml } = await import("./fcpxml");
const { edlTracks, tc, toEdl } = await import("./edl");
const { exportGaps, handoverReadme } = await import("./carry");
const { mediaPaths, namesOf } = await import("./media");
const { otioText, toOtio } = await import("./otio");
const { emptyTracks, sourceOf } = await import("./timeline");
const { importTimeline, timelineSources } = await import("../../contracts/timeline-import");

const golden = (name: string) => path.join(import.meta.dirname, "golden", name);
/** Compares with the golden file; UPDATE_GOLDEN=1 writes it instead (read the diff before committing one). */
function matchGolden(name: string, text: string) {
  if (process.env.UPDATE_GOLDEN) writeFileSync(golden(name), text);
  expect(text).toBe(readFileSync(golden(name), "utf8"));
}

/** Two cuts at 29.97 fps: Take A (29.97, starts at 01:00:00;00 drop frame) wide, then Take B (59.94, no timecode) punched in. */
function twoCuts(): Timeline {
  const probe = { duration: 20, width: 1080, height: 1920, rotation: 0, format: "mov", vcodec: "h264", pixFmt: "yuv420p", acodec: "aac" };
  const tl: Timeline = {
    name: "Tiny Acrobatics v1",
    fps: 29.97,
    width: 1080,
    height: 1920,
    sources: {
      ver_a: sourceOf("ver_a", "Take A", { ...probe, fps: 29.97, timecode: "01:00:00;00" }),
      ver_b: sourceOf("ver_b", "Take B", { ...probe, fps: 59.94 }),
    },
    tracks: emptyTracks(),
    markers: [
      { rec: 0, name: "L1", color: "BLUE", note: "We teach rolls" },
      { rec: 45, name: "L2", color: "BLUE", note: "Join the class & stay" },
    ],
  };
  tl.tracks.V1.items = [
    { src: "ver_a", in: 12, len: 45, rec: 0, link: "c1" },
    { src: "ver_b", in: 300, len: 60, rec: 45, link: "c2", zoom: 1.15, tilt: -34.56 },
  ];
  tl.tracks.A1.items = tl.tracks.V1.items.map(({ zoom: _z, tilt: _t, ...i }) => i);
  return tl;
}
const files = { ver_a: "/Users/tiny/Footage/Take A.mov", ver_b: "/Users/tiny/Footage/Take B.mov" };

/** A planned edit at 25 fps: a punch-in, a reversed shot at double speed that dissolves in, a whip in with a shake and a freeze. */
function planned(): Timeline {
  const probe = { duration: 20, width: 1920, height: 1080, rotation: 0, format: "mov", vcodec: "h264", pixFmt: "yuv420p", acodec: "aac", fps: 25 };
  const tl: Timeline = { name: "Tiny Acrobatics reel", fps: 25, width: 1080, height: 1920, sources: { ver_a: sourceOf("ver_a", "Take A", probe) }, tracks: emptyTracks(), markers: [] };
  tl.tracks.V1.items = [
    { src: "ver_a", in: 0, len: 25, rec: 0, zoom: 3.2, fx: [{ type: "punch", at: 0.2, amount: 1.3 }] },
    { src: "ver_a", in: 100, len: 25, rec: 25, zoom: 3.2, speed: 2, enter: "dissolve", fx: [{ type: "reverse" }] },
    { src: "ver_a", in: 200, len: 25, rec: 50, zoom: 3.2, enter: "whip", fx: [{ type: "shake", at: 0.2, dur: 0.12, amount: 0.5 }, { type: "freeze", at: 0.6, dur: 0.2 }] },
  ];
  return tl;
}

beforeAll(() => {
  setOff(createUser("mem-a", "password1", { role: "user" }), []);
  libraryDb().exec(`
    INSERT INTO libraries (id, workspace_id, name, storage_kind, storage_config, settings, created_at) VALUES
      ('lib_a', 'mem-a', 'A', 'local', NULL, '{"upload":"all"}', 0),
      ('lib_s3', 'mem-a', 'Bucket', 's3', '{"mode":"own","endpoint":"http://127.0.0.1:9","region":"us-east-1","bucket":"tiny","pathStyle":true,"accessKey":"test","secretKey":"test"}', '{"upload":"all"}', 0);
    INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES
      ('ast_1', 'lib_a', 'video', 'Take A', 'mem-a', 0), ('ast_2', 'lib_a', 'video', 'Take A', 'mem-a', 0),
      ('ast_3', 'lib_a', 'video', 'Watched', 'mem-a', 0), ('ast_4', 'lib_s3', 'video', 'Take A', 'mem-a', 0);
  `);
  const add = (id: string, asset: string, key: string, sourcePath: string | null, mime: string) =>
    libraryDb()
      .prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, source_path, bytes, sha256, mime, state, created_by, created_at) VALUES (?, ?, 1, ?, ?, 1, ?, ?, 'ready', 'mem-a', 0)")
      .run(id, asset, key, sourcePath, `sha-${id}`, mime);
  add("ver_1", "ast_1", "libraries/lib_a/v/ver_1/source", null, "video/quicktime");
  add("ver_2", "ast_2", "libraries/lib_a/v/ver_2/source", null, "video/quicktime");
  add("ver_3", "ast_3", "libraries/lib_a/v/ver_3/source", "/Users/tiny/Footage/Watched.mov", "video/quicktime");
  add("ver_4", "ast_4", "libraries/lib_s3/v/ver_4/source", null, "video/mp4");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe.skipIf(rootReplaced)("AI Editor export", () => {
  it("writes exact frame times: 1001-based for 29.97 and 59.94, whole for 25", () => {
    expect(frameDuration(29.97)).toEqual([1001, 30000]);
    expect(frameDuration(59.94)).toEqual([1001, 60000]);
    expect(frameDuration(23.976)).toEqual([1001, 24000]);
    expect(frameDuration(25)).toEqual([1, 25]);
    expect(time(30, 29.97)).toBe("1001/1000s");
    expect(time(50, 25)).toBe("2s");
    expect(time(0, 25)).toBe("0s");
  });

  it("OTIO of a two-cut timeline matches the golden file: source ranges with timecode, markers, links, transform", () => {
    matchGolden("two-cuts.otio", `${otioText(toOtio(twoCuts(), files))}\n`);
  });

  it("OTIO text writes times and effect values with a decimal point, as Resolve 21.2 needs to import it at all", () => {
    const text = otioText(toOtio(twoCuts(), files));
    expect(text).not.toMatch(/"(rate|value|Default Parameter Value|Parameter Value|maxValue|minValue)": -?\d+[,\n]/);
    expect(text).toMatch(/"maxValue": 100\.0/);
    expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(toOtio(twoCuts(), files)))); // the same numbers
    expect(text).toMatch(/"Link Group ID": \d+[,\n]/); // ids stay whole
  });

  it("FCPXML of a two-cut timeline matches the golden file", () => {
    matchGolden("two-cuts.fcpxml", toFcpxml(twoCuts(), files));
  });

  it("EDL of a two-cut timeline matches the golden file and reads back with the cuts, files and source timecodes", () => {
    const edl = toEdl(twoCuts(), files);
    matchGolden("two-cuts.edl", edl);
    const view = importTimeline("Tiny.edl", edl, 29.97);
    expect(view.tracks.map((t) => t.id)).toEqual(["V1"]); // the voice is the shots' own (AA/V)
    expect(view.tracks[0]!.items.map((i) => [i.rec, i.len])).toEqual([[0, 45], [45, 60]]);
    expect(Object.values(timelineSources("Tiny.edl", edl, 29.97))).toEqual([files.ver_a, files.ver_b]);
    // Take A starts at 01:00:00;00 drop frame: its in-point 12 is labelled 01:00:00;12, as the file says
    expect(edl).toContain("001  AX       AA/V  C        01:00:00;12 01:00:01;27 01:00:00:00 01:00:01:15");
    // Take B at 59.94 from 0: frame 300 is 5 s, 150 frames at 30
    expect(edl).toContain("002  AX       AA/V  C        00:00:05:00 00:00:07:00 01:00:01:15 01:00:03:15");
  });

  it("EDL: voice apart from a shot is an audio event, B-roll its own file, switched-off clips left out", () => {
    const tl = twoCuts();
    tl.tracks.A1.items[1] = { ...tl.tracks.A1.items[1]!, rec: 40, len: 65 }; // a J cut: the voice starts early
    tl.tracks.V2.items = [{ src: "ver_a", in: 100, len: 20, rec: 50 }, { src: "ver_b", in: 0, len: 10, rec: 80, enabled: false }];
    const edl = toEdl(tl, files);
    expect(edl.match(/^\d{3} .*$/gm)!.map((l) => l.split(/\s+/)[2])).toEqual(["AA/V", "A", "V"]);
    expect(edlTracks(tl)).toEqual(["V1", "V2"]);
    const b = toEdl(tl, files, "V2");
    expect(b).toMatch(/^TITLE: Tiny Acrobatics v1 V2$/m);
    expect(b.match(/^\d{3} /gm)).toHaveLength(1);
    tl.tracks.V2.hidden = true;
    expect(edlTracks(tl)).toEqual(["V1"]);
    expect(tc(3600 * 25 + 25 * 61 + 3, 25)).toBe("01:01:01:03");
    // drop frame: the label skips ;00 and ;01 at each minute but every tenth, and round-trips through the reader's maths
    expect(tc(1800, 29.97, true)).toBe("00:01:00;02");
    expect(tc(17982, 29.97, true)).toBe("00:10:00;00");
    expect(tc(107892, 29.97, true)).toBe("01:00:00;00");
    expect(tc(3600, 59.94, true)).toBe("00:01:00;04");
    expect(tc(3599, 59.94, true)).toBe("00:00:59;59");
  });

  it("the hand-over README names each editor's file and what it leaves out", () => {
    const tl = planned();
    const text = handoverReadme("Tiny reel", tl, exportGaps(tl));
    expect(text).toContain("Tiny reel.fcpxml: Final Cut Pro");
    expect(text).toContain("Tiny reel.edl (and Tiny reel.V2.edl for the B-roll)");
    expect(text).toMatch(/Premiere Pro.*\n  Not carried from the preview: .*dissolves on 1 shot/);
  });

  it("FCP 7 XML (Premiere) reads back with the cuts, the files, their in-points and the lines", () => {
    const xml = toFcp7Xml(twoCuts(), files);
    const view = importTimeline("Tiny.xml", xml);
    const lane = (id: string) => view.tracks.find((t) => t.id === id)!.items.map((i) => [i.rec, i.len]);
    expect(lane("V1")).toEqual(lane("A1"));
    expect(Object.values(timelineSources("Tiny.xml", xml))).toEqual([files.ver_a, files.ver_b]);
    expect(xml).toContain("<in>150</in><out>210</out>"); // 59.94fps source in=300 (5.005s) expressed in 29.97fps clipitem frames (150..210)
    expect(xml).toContain("<timebase>60</timebase><ntsc>TRUE</ntsc>"); // native 59.94fps preserved on <file>
    expect(view.markers.map((m) => [m.frame, m.name])).toEqual([[0, "L1"], [45, "L2"]]);
    expect(lane("V1")).toEqual([[0, 45], [45, 60]]);
  });

  it("a planned edit's moves are keyframes, its reverse and freeze retimes, its dissolve a transition (FCPXML, FCP 7 XML)", () => {
    const f = { ver_a: files.ver_a };
    const fcpxml = toFcpxml(planned(), f);
    matchGolden("planned.fcpxml", fcpxml);
    expect(fcpxml).toContain('<transition name="Cross Dissolve" offset="90021/25s" duration="8/25s">'); // 0.3 s centred on the cut at 1 s
    const otio = JSON.stringify(toOtio(planned(), f));
    expect(otio).toContain('{"OTIO_SCHEMA":"Transition.1","metadata":{},"name":"Cross Dissolve","transition_type":"SMPTE_Dissolve","in_offset":{"OTIO_SCHEMA":"RationalTime.1","rate":25,"value":4},"out_offset":{"OTIO_SCHEMA":"RationalTime.1","rate":25,"value":4}}');
    const xml = toFcp7Xml(planned(), f);
    matchGolden("planned.xml", xml);
    expect(xml).toContain("<in>100</in><out>150</out>"); // double speed: 25 frames span 50 of the file
    // the cuts still read back where they are
    expect(importTimeline("Tiny.xml", xml).tracks.find((t) => t.id === "V1")!.items.map((i) => [i.rec, i.len])).toEqual([[0, 25], [25, 25], [50, 25]]);
  });

  it("a reframed shot's moving window is keyed: Pan in the OTIO by frame from the clip's start, position in the FCPXML in the clip's time", () => {
    // a 16:9 take in a 9:16 frame, filled: the window held left for 1 s, eased right over 1 s, then cut back to the middle
    const tl: Timeline = {
      name: "m1", fps: 25, width: 1080, height: 1920, markers: [], tracks: emptyTracks(),
      sources: { s: { versionId: "s", name: "Talk", fps: 25, tc: 0, dur: 2500, w: 1920, h: 1080 } },
    };
    const path = [{ t: 0, x: 0 }, { t: 1, x: 0 }, { t: 2, x: 1 }, { t: 3, x: 1 }, { t: 3, x: 0.5 }];
    tl.tracks.V1.items.push({ src: "s", in: 250, len: 100, rec: 0, zoom: 3.1605, path });
    const room = 1080 * 3.1605 - 1080; // how far the picture can move, in timeline px
    const text = otioText(toOtio(tl, { s: "/footage/talk.mov" }));
    const pan = (JSON.parse(text).tracks.children[0].children[0].effects[0].metadata.Resolve_OTIO.Parameters as { "Parameter ID": string; "Key Frames": Record<string, { Value: number }> }[])
      .find((p) => p["Parameter ID"] === "transformationPan")!["Key Frames"];
    const at = (f: number) => pan[String(f)]?.Value;
    expect(at(0)).toBeCloseTo(room / 2 / 1080, 4); // the picture's left edge on the frame's: moved right by half the room
    expect(at(25)).toBeCloseTo(room / 2 / 1080, 4);
    expect(at(50)).toBeCloseTo(-room / 2 / 1080, 4);
    // the cut: the frame before at the right, the frame of it in the middle
    expect([at(74), at(75)].map((v) => Math.round(v! * 1e3) / 1e3)).toEqual([Math.round((-room / 2 / 1080) * 1e3) / 1e3, 0]);
    expect(Object.keys(pan).length).toBeLessThan(40); // the hold is two keys, the ease a key a frame at most
    expect(text).toMatch(/"Value": 0\.0[,\n]/); // a whole Value written as Resolve needs it
    const xml = toFcpxml(tl, { s: "/footage/talk.mov" });
    // the clip's own time starts at its in point (10 s): keys from there, linear, x in hundredths of the frame's height
    expect(xml).toContain(`<keyframe time="10s" value="${Math.round((room / 2 / 1920) * 1e5) / 1e3} 0" interp="linear" curve="linear"/>`);
    expect(xml).toContain(`<keyframe time="13s" value="0 0" interp="linear" curve="linear"/>`);
    expect(xml).not.toMatch(/<adjust-transform position=/);
  });

  it("a reframed window and a move on one shot are one transform: the pan keys are the window's plus the move's", () => {
    // the window held left, then eased right; the shot whips in and punches in at 0.4 s
    const tl: Timeline = {
      name: "m2", fps: 25, width: 1080, height: 1920, markers: [], tracks: emptyTracks(),
      sources: { s: { versionId: "s", name: "Talk", fps: 25, tc: 0, dur: 2500, w: 1920, h: 1080 } },
    };
    const path = [{ t: 0, x: 0 }, { t: 1, x: 0 }, { t: 2, x: 1 }];
    tl.tracks.V1.items.push({ src: "s", in: 250, len: 75, rec: 0, zoom: 3.1605, path, enter: "whip", fx: [{ type: "punch", at: 0.4, amount: 1.3 }] });
    const room = 1080 * 3.1605 - 1080;
    const x0 = room / 2 + 1080 / 4; // the window's pan plus the whip's slide, on the first frame
    const fx = JSON.parse(otioText(toOtio(tl, { s: "/footage/talk.mov" }))).tracks.children[0].children[0].effects as { metadata: { Resolve_OTIO: { Parameters: { "Parameter ID": string; "Key Frames": Record<string, { Value: number }> }[] } } }[];
    expect(fx).toHaveLength(1);
    const keys = (id: string) => fx[0]!.metadata.Resolve_OTIO.Parameters.find((p) => p["Parameter ID"] === id)!["Key Frames"];
    expect(keys("transformationPan")["0"]!.Value).toBeCloseTo(x0 / 1080, 4);
    expect(keys("transformationPan")["3"]!.Value).toBeCloseTo(room / 2 / 1080, 4); // the whip has landed, the window still left
    expect(keys("transformationPan")["50"]!.Value).toBeCloseTo(-room / 2 / 1080, 4);
    expect(Math.max(...Object.values(keys("transformationZoomX")).map((k) => k.Value))).toBeCloseTo(3.1605 * 1.3, 3); // the punch
    expect(keys("transformationTilt")).toEqual({});
    const xml = toFcpxml(tl, { s: "/footage/talk.mov" });
    expect(xml.match(/<adjust-transform/g)).toHaveLength(1);
    const first = xml.match(/<param name="position">\s*<keyframeAnimation>\s*<keyframe time="10s" value="([-\d.]+) 0"/);
    expect(Number(first![1])).toBeCloseTo((x0 / 1920) * 100, 2);
    expect(xml).toMatch(/<param name="scale">[\s\S]*value="4\.1\d* 4\.1\d*"/);
    // Premiere: the same sum on Basic Motion's center, as a fraction of the frame's width
    const horiz = toFcp7Xml(tl, { s: "/footage/talk.mov" }).match(/<parameterid>center<\/parameterid>.*?<keyframe><when>250<\/when><value><horiz>([-\d.]+)<\/horiz>/);
    expect(Number(horiz![1])).toBeCloseTo(x0 / 1080, 4);
  });

  it("a take with no picture (a voice recording) is a gap on the video track and a clip on the voice track; its B-roll stays", () => {
    const tl = twoCuts();
    tl.sources.ver_a = { ...tl.sources.ver_a!, w: 0, h: 0 };
    tl.tracks.V1.items = [tl.tracks.V1.items[0]!];
    tl.tracks.A1.items = [tl.tracks.A1.items[0]!];
    tl.tracks.V2.items = [{ src: "ver_b", in: 0, len: 45, rec: 0 }];
    const tracks = (toOtio(tl, files) as { tracks: { children: { name: string; children: { OTIO_SCHEMA: string }[] }[] } }).tracks.children;
    const kinds = (name: string) => tracks.find((t) => t.name === name)!.children.map((c) => c.OTIO_SCHEMA);
    expect(kinds("Speaker")).toEqual(["Gap.1"]);
    expect(kinds("Voice")).toEqual(["Clip.2"]);
    expect(kinds("B-roll")).toEqual(["Clip.2"]);
    // FCPXML: a sound-only asset, with a frame size a reader accepts
    const xml = toFcpxml(tl, files);
    expect(xml).toContain('hasVideo="0"');
    expect(xml).not.toContain('width="0"');
  });

  it("links a local library's files into the edit's media folder under unique names; a watched file stays where it is", async () => {
    for (const v of ["ver_1", "ver_2"]) {
      const f = path.join(dir, `${v}.bin`);
      writeFileSync(f, v);
      await blobs.put(`libraries/lib_a/v/${v}/source`, f);
    }
    expect(namesOf([{ id: "a", title: "Take/A", source_path: null, mime: "video/mp4" }, { id: "b", title: "take/a", source_path: null, mime: "video/mp4" }])).toEqual({
      a: "Take A.mp4",
      b: "take a 2.mp4",
    });
    // a title that would name the folder itself or its parent, with no known extension, is never "." or ".."
    expect(namesOf([{ id: "a", title: " ..", source_path: null, mime: "video/x-unknown" }, { id: "b", title: ". .", source_path: null, mime: null }])).toEqual({
      a: "Untitled",
      b: "Untitled 2",
    });
    const e = (await createEdit("mem-a", { sources: ["ver_1", "ver_2", "ver_3"] }))!;
    const m = await mediaPaths(e, ["ver_1", "ver_2", "ver_3"]);
    const media = path.join(editDir(e.id), "media");
    expect(m.files).toEqual({ ver_1: path.join(media, "Take A.mov"), ver_2: path.join(media, "Take A 2.mov"), ver_3: "/Users/tiny/Footage/Watched.mov" });
    expect(statSync(m.files.ver_1!).ino).toBe(statSync(await blobs.localCopy("libraries/lib_a/v/ver_1/source")).ino); // a hard link, no copy
    expect(m.downloads).toEqual([]);
    expect((await mediaPaths(e, ["ver_1"])).files.ver_1).toBe(m.files.ver_1); // again: the same name, replaced in place
  });

  it("a bucket library's files are relative media/ paths with a download link; the zip holds both timelines and the list", async () => {
    const e = (await createEdit("mem-a", { name: "Bucket edit", sources: ["ver_4"] }))!;
    const m = await mediaPaths(e, ["ver_4"]);
    expect(m.files).toEqual({ ver_4: "media/Take A.mp4" });
    expect(m.downloads).toHaveLength(1);
    expect(m.downloads[0]!.url).toMatch(/^http:\/\/127\.0\.0\.1:9\/tiny\/libraries\/lib_s3\/v\/ver_4\/source\?.*X-Amz-Signature=/);

    const tl = twoCuts();
    tl.sources = { ver_4: { ...tl.sources.ver_a!, versionId: "ver_4" } };
    for (const t of ["V1", "A1"] as const) tl.tracks[t].items = tl.tracks[t].items.map((i) => ({ ...i, src: "ver_4" }));
    await saveDraft(e.id, "v1", { timeline: tl, notes: [] });
    const login = await app.request("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "mem-a", password: "password1" }) });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const get = (q: string) => app.request(`/api/editor/${e.id}/drafts/v1/export${q}`, { headers: { cookie } });

    const otio = await get("?format=otio");
    expect(otio.headers.get("content-disposition")).toBe('attachment; filename="Bucket edit v1.otio"');
    expect(JSON.stringify(await otio.json())).toContain('"target_url":"media/Take A.mp4"');
    expect(await (await get("?format=fcpxml")).text()).toContain('src="media/Take%20A.mp4"');
    const edl = await get("?format=edl");
    expect(edl.headers.get("content-disposition")).toBe('attachment; filename="Bucket edit v1.edl"');
    expect(await edl.text()).toContain("* SOURCE FILE: media/Take A.mp4");
    expect((await get("?format=aaf")).status).toBe(400);
    const zipRes = await get("");
    expect(zipRes.headers.get("content-type")).toBe("application/zip");
    expect(zipRes.headers.get("content-disposition")).toBe('attachment; filename="Bucket edit v1.zip"');
    expect(zipRes.headers.get("cache-control")).toBe("no-store");
    expect(zipRes.body).toBeInstanceOf(ReadableStream);
    const zip = Buffer.from(await zipRes.arrayBuffer());
    const text = zip.toString("latin1");
    for (const f of ["Bucket edit v1/Bucket edit v1.otio", "Bucket edit v1/Bucket edit v1.fcpxml", "Bucket edit v1/Bucket edit v1.edl", "Bucket edit v1/README.txt", "Bucket edit v1/media/Download media.txt"]) expect(text).toContain(f);
    expect(text).not.toContain("v1.V2.edl"); // no B-roll, no second EDL
  });

  it("proxies only: the timelines name the original on the user's computer with its own size, rate and timecode, and give that path back", async () => {
    const original = "/Users/tiny/Footage/4K/Take C.mov"; // not on this server: the AI read its 720p proxy
    libraryDb().exec(`
      INSERT INTO libraries (id, workspace_id, name, storage_kind, storage_config, created_at) VALUES
        ('lib_px', 'mem-a', 'Proxies', 'local', '{"proxies":{"kind":"s3","mode":"server"}}', 0);
      INSERT INTO assets (id, library_id, kind, title, created_by, created_at) VALUES ('ast_px', 'lib_px', 'video', 'Take C', 'mem-a', 0);
      INSERT INTO asset_versions (id, asset_id, n, source_key, source_path, bytes, sha256, mime, state, created_by, created_at)
        VALUES ('ver_px', 'ast_px', 1, 'libraries/lib_px/v/ver_px/source', '${original}', 1, 'sha-px', 'video/quicktime', 'missing', 'mem-a', 0);
      INSERT INTO derivatives (version_id, kind, storage_key, bytes) VALUES ('ver_px', 'proxy', 'libraries/lib_px/v/ver_px/proxy.mp4', 1);
    `);
    const e = (await createEdit("mem-a", { name: "Proxy edit", sources: ["ver_px"] }))!;
    expect((await mediaPaths(e, ["ver_px"])).files).toEqual({ ver_px: original });

    const tl = twoCuts();
    const probe = { duration: 20, width: 3840, height: 2160, rotation: 0, format: "mov", vcodec: "h264", pixFmt: "yuv420p", acodec: "aac" };
    tl.sources = { ver_px: sourceOf("ver_px", "Take C", { ...probe, fps: 25, timecode: "10:00:00:00" }) };
    tl.fps = 25;
    for (const t of ["V1", "A1"] as const) tl.tracks[t].items = tl.tracks[t].items.map((i) => ({ ...i, src: "ver_px" }));
    await saveDraft(e.id, "v1", { timeline: tl, notes: [] });
    const login = await app.request("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "mem-a", password: "password1" }) });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const get = (q: string) => app.request(`/api/editor/${e.id}/drafts/v1/export${q}`, { headers: { cookie } });

    const fcpxml = await (await get("?format=fcpxml")).text();
    expect(fcpxml).toContain('<format id="r2" frameDuration="1/25s" width="3840" height="2160"/>');
    expect(fcpxml).toContain(`start="${time(10 * 3600 * 25, 25)}"`);
    expect(fcpxml).toContain('src="file:///Users/tiny/Footage/4K/Take%20C.mov"');
    const otio = await (await get("?format=otio")).text();
    expect(otio).toContain(`"target_url": "${original}"`);
    // what Review reads back from either file: the original's path, which "Find the original files" looks for by name
    for (const [name, text] of [["Proxy edit.fcpxml", fcpxml], ["Proxy edit.otio", otio]]) expect(Object.values(timelineSources(name, text))).toEqual([original]);
  });

  it("multi-track export emits V1..V4 and A1..A4 with audio gain_db and markers across FCPXML, FCP 7 XML, OTIO, and EDL", () => {
    const tl = twoCuts();
    tl.tracks.V2.items = [{ src: "ver_b", in: 0, len: 20, rec: 10 }];
    tl.tracks.V3 = { name: "Video 3", items: [{ src: "ver_a", in: 12, len: 15, rec: 50 }] };
    tl.tracks.V4 = { name: "Video 4", items: [{ src: "ver_b", in: 10, len: 10, rec: 70 }] };
    tl.tracks.A1.items[0] = { ...tl.tracks.A1.items[0]!, gainDb: -2.5 };
    tl.tracks.A2.items = [{ src: "ver_a", in: 0, len: 90, rec: 0, gainDb: -14 }];
    tl.tracks.A3.items = [{ src: "ver_b", in: 0, len: 15, rec: 45, gainDb: -6 }];
    tl.tracks.A4 = { name: "Audio 4", items: [{ src: "ver_a", in: 0, len: 20, rec: 60, ...({ gain_db: -9 } as object) }] };

    // FCPXML 1.10: V2..V4 on lanes +1..+3, A2..A4 on lanes -1..-3, <adjust-volume>, and <marker>
    const fcpxml = toFcpxml(tl, files);
    expect(fcpxml).toContain('lane="1"');
    expect(fcpxml).toContain('lane="2"');
    expect(fcpxml).toContain('lane="3"');
    expect(fcpxml).toContain('lane="-1"');
    expect(fcpxml).toContain('lane="-2"');
    expect(fcpxml).toContain('lane="-3"');
    expect(fcpxml).toContain('<adjust-volume amount="-2.5dB"/>');
    expect(fcpxml).toContain('<adjust-volume amount="-14dB"/>');
    expect(fcpxml).toContain('<adjust-volume amount="-6dB"/>');
    expect(fcpxml).toContain('<adjust-volume amount="-9dB"/>');
    expect(fcpxml).toContain('value="L1"');
    expect(fcpxml).toContain('value="L2"');

    // Premiere FCP 7 XML: 4 video tracks, 4 audio tracks, Audio Levels filter, sequence markers
    const xml = toFcp7Xml(tl, files);
    const videoSection = xml.match(/^ {6}<video>[\s\S]*?^ {6}<\/video>/m)![0];
    const audioSection = xml.match(/^ {6}<audio>[\s\S]*?^ {6}<\/audio>/m)![0];
    expect(videoSection.match(/<track>/g)).toHaveLength(4);
    expect(audioSection.match(/<track>/g)).toHaveLength(4);
    expect(audioSection).toContain("<effectid>audiolevels</effectid>");
    expect(audioSection).toContain("<parameterid>gaindb</parameterid><name>Gain (dB)</name><value>-14</value>");
    expect(xml).toContain("<marker><name>L1</name>");
    expect(importTimeline("Multi.xml", xml).tracks.map((t) => t.id)).toEqual(["V4", "V3", "V2", "V1", "A1", "A2", "A3", "A4"]);

    // OTIO: all 8 tracks, gain_db metadata + Fairlight volume effect, markers
    const otio = JSON.parse(otioText(toOtio(tl, files)));
    expect(otio.tracks.children).toHaveLength(8);
    const a4 = otio.tracks.children.find((t: { name: string }) => t.name === "Audio 4");
    expect(a4.children.find((c: { OTIO_SCHEMA: string }) => c.OTIO_SCHEMA === "Clip.2").metadata.gain_db).toBe(-9);
    expect(otio.tracks.markers).toHaveLength(2);

    // EDL: enumerates V1..V4 and A2..A4 cleanly
    expect(edlTracks(tl)).toEqual(["V1", "V2", "V3", "V4", "A2", "A3", "A4"]);
    const a2Edl = toEdl(tl, files, "A2");
    expect(a2Edl).toContain("TITLE: Tiny Acrobatics v1 A2");
    expect(a2Edl).toContain("001  AX       A2    C");
  });

  it("bundles post/ processed clips into export zip under media/post/ and supports renewable 7-30d manifest & relative paths", async () => {
    const { saveStep } = await import("./store");
    const e = (await createEdit("mem-a", { name: "Post Handover", sources: ["ver_4"] }))!;
    const tl = twoCuts();
    tl.sources = { ver_4: { ...tl.sources.ver_a!, versionId: "ver_4" } };
    for (const t of ["V1", "A1"] as const) tl.tracks[t].items = tl.tracks[t].items.map((i) => ({ ...i, src: "ver_4" }));
    await saveDraft(e.id, "v1", { timeline: tl, notes: [] });
    // Simulate a finished post-processing clip on server disk
    const postDir = path.join(editDir(e.id), "post", "v1", "denoise");
    mkdirSync(postDir, { recursive: true });
    const postClip = path.join(postDir, "Take A clean.mov");
    writeFileSync(postClip, "fake-post-mov-bytes");
    await saveStep(e.id, "post", { v1: { files: { ver_4: postClip }, notes: [] } });

    const login = await app.request("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "mem-a", password: "password1" }) });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const get = (q: string) => app.request(`/api/editor/${e.id}/drafts/v1/export${q}`, { headers: { cookie } });

    // Zip bundles media/post/Take A clean.mov and media/manifest.json without leaking server-disk paths
    const zipBuf = Buffer.from(await (await get("?format=zip&ttlDays=14")).arrayBuffer());
    const zipStr = zipBuf.toString("latin1");
    expect(zipStr).toContain("Post Handover v1/media/post/Take A clean.mov");
    expect(zipStr).toContain("Post Handover v1/media/manifest.json");
    expect(zipStr).not.toContain(postDir);

    // Renewable manifest endpoint clamps ttlDays to 7..30
    const mDefault = (await (await get("?format=manifest&ttlDays=2")).json()) as {
      ttlDays: number;
      renewable: boolean;
      renewPath: string;
    };
    expect(mDefault.ttlDays).toBe(7);
    expect(mDefault.renewable).toBe(true);
    expect(mDefault.renewPath).toContain("format=manifest");
    const mClamped = (await (await get("?format=manifest&ttlDays=90")).json()) as { ttlDays: number };
    expect(mClamped.ttlDays).toBe(30);

    // Relative single-file export maps post/ clips to project-relative media/post/... for multi-machine agencies
    const relOtio = await (await get("?format=otio&relative=1")).text();
    expect(relOtio).toContain('"target_url": "media/post/Take A clean.mov"');
    expect(relOtio).not.toContain(postDir);
  });

  it("toFcpxml handles fractional frames without infinite recursion and separates solo A1 (-1) from A2 (-2)", () => {
    const tl: Timeline = {
      name: "Audio Only",
      fps: 29.97,
      width: 1080,
      height: 1920,
      sources: {
        ver_a: { versionId: "ver_a", name: "Voice", fps: 29.97, tc: 0, dur: 300, w: 0, h: 0 },
        ver_b: { versionId: "ver_b", name: "Music", fps: 29.97, tc: 0, dur: 300, w: 0, h: 0 },
      },
      tracks: emptyTracks(),
      markers: [],
    };
    tl.tracks.A1.items = [{ src: "ver_a", in: 10.4, len: 45.6, rec: 0 }];
    tl.tracks.A2.items = [{ src: "ver_b", in: 0, len: 45, rec: 0, gainDb: -12 }];
    const xml = toFcpxml(tl, { ver_a: "/tmp/voice.wav", ver_b: "/tmp/music.wav" });
    expect(xml).toContain('lane="-1"');
    expect(xml).toContain('lane="-2"');
    expect(xml).not.toContain("NaN");
  });
});
