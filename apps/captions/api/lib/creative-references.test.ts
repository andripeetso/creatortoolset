import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, expect, it } from "vitest";

const root = mkdtempSync(path.join(tmpdir(), "creative-references-"));
process.env.DATA_DIR = root;
process.env.APP_SECRET = "test-context";
const { chatReferences, keepReferences, parseReference, removeReference, savedPicture, savedReferences, referenceStore } = await import("./creative-references");
const scope = { username: "studio", workspace: "film" };
const first = parseReference({ title: "Cut", quote: "Hold for the landing.", observed_at: 70, production_id: "landing", aliases: ["Early cut"],
  actor: "user", relations: [{ type: "supersedes", id: "before", revision: 1, actor: "user" }] });
const batch = (key: string, dry = false) => keepReferences(scope, [first, first], undefined, undefined, undefined, key, dry);

afterAll(() => rmSync(root, { recursive: true, force: true }));

it("previews imports without writing, retries by event and row, and preserves subsequent edits and deletion", () => {
  expect(batch("a", true).map(x => x.receipt)).toEqual(["new", "new"]);
  expect(existsSync(path.join(root, "creative-references.sqlite"))).toBe(false);
  const [one, two] = batch("a");
  expect(one.id).not.toBe(two.id);
  expect(one).toMatchObject({ ...first, revision: 1, receipt: "created" });
  expect(one.indexed_at).toBeGreaterThan(first.observed_at!);
  expect(batch("a").map(r => r.id)).toEqual([one.id, two.id]);
  expect(batch("b", true).map(r => r.receipt)).toEqual(["ambiguous", "ambiguous"]);
  expect(batch("b")[0].id).not.toBe(one.id);
  expect(() => keepReferences(scope, [first], undefined, undefined, undefined, "a")).toThrow(/different contents/);
  expect(keepReferences(scope, [first], undefined, undefined, undefined, "a", true)[0].receipt).toBe("conflict");
  keepReferences(scope, [{ ...first, title: "Revised" }], one);
  expect(removeReference(scope, two.id, 1)).toBe(true);
  expect(batch("a")).toMatchObject([{ title: "Revised", revision: 2, receipt: "existing" }, { receipt: "deleted" }]);
  expect(savedReferences(scope)).toHaveLength(3);
  const history = savedReferences(scope, undefined, true);
  expect(history).toHaveLength(4);
  expect(history.filter(x => x.id === one.id).map(x => x.title)).toEqual(["Revised", first.title]);
  expect(() => parseReference({ ...first, relations: [{ type: "invalid" }] })).toThrow(/relation/);
});

it("deduplicates each recovered attachment separately, including missing pictures, discarded observations and workspace erasure", async () => {
  const local = { ...scope, workspace: "other" };
  const chat = { chat: "a", message: "b" };
  const image = parseReference({ title: "Picture", source: "image:c" });
  const link = parseReference({ title: "Link", source: "https://example.org" });
  const [pic] = keepReferences(local, [image], undefined, chat);
  const picture = new Map([[image.source!, { type: "image/png", bytes: Buffer.from("sample") }]]);
  const [, added] = keepReferences(local, [image, link], undefined, chat, picture);
  expect(savedReferences(local)).toHaveLength(2);
  expect(Buffer.from(savedPicture(local, pic.id)!.bytes).toString()).toBe("sample");
  removeReference(local, added.id, 1);
  expect(keepReferences(local, [link], undefined, chat)[0].receipt).toBe("deleted");
  await referenceStore(local.username, local.workspace).drop();
  expect(keepReferences(local, [link], undefined, chat)[0].receipt).toBe("created");
});

it("keeps direct feedback as a dated observation with the selection and edit, never as a rule", () => {
  expect(chatReferences({ role: "user", id: "m", text: "No jump.", quote: "Act 2", at: 123 }, [], "edit1"))
    .toMatchObject([{ kind: "observation", observed_at: 123, selection: "Act 2", quote: "No jump.", edit_id: "edit1" }]);
});

it("preserves a completed upload in its own library after the temporary file and reference are removed", async () => {
  await import("../boot");
  const { createUser } = await import("../users");
  const { keepFetched, removeFile } = await import("../assistant-files");
  const { availableAttachment, preserveAttachment } = await import("./reference-media");
  const { libraryDb, blobs } = await import("../library/db");
  const { homeOf } = await import("../library/access");
  const { username } = createUser("takes", "password1", { role: "admin" });
  const local = { username, workspace: "" };
  libraryDb().prepare("INSERT INTO libraries (id,workspace_id,name,storage_kind,settings,created_at) VALUES ('lib_takes',?,'Library','local',?,0)")
    .run(homeOf(username), JSON.stringify({ upload: "all" }));
  const bytes = Buffer.from("example audio");
  const file = await keepFetched(username, "take.wav", "audio/wav", new Response(bytes).body!);
  const original = parseReference({ source: "file:" + file.id, title: file.name });
  const [ref] = keepReferences(local, [original], undefined, { chat: "c", message: "m" });
  await Promise.all([preserveAttachment(local, ref), preserveAttachment(local, ref)]);
  const read = savedReferences(local, ref.id)[0];
  expect(read.attachment).toMatchObject({ state: "saved", sha256: createHash("sha256").update(bytes).digest("hex") });
  await removeFile(username, file.id);
  expect(await availableAttachment(local, read)).toMatchObject({ state: "saved", version_id: read.attachment!.version_id });
  expect(await availableAttachment(scope, read)).toMatchObject({ state: "incomplete" });
  const version = read.attachment!.version_id!;
  const location = path.join(root, "camera.wav");
  libraryDb().prepare("UPDATE asset_versions SET mac_path=? WHERE id=?").run(location, version);
  const [onDisk] = keepReferences(local, [parseReference({ title: file.name, source: location })], undefined, { chat: "c", message: "local" });
  await preserveAttachment(local, onDisk);
  const pinned = savedReferences(local, onDisk.id)[0];
  expect(pinned.attachment?.version_id).toBe(version);
  libraryDb().prepare("UPDATE asset_versions SET mac_path=NULL, full_sha256=? WHERE id=?").run("a".repeat(64), version);
  expect(await availableAttachment(local, pinned)).toMatchObject({ state: "incomplete", reason: expect.stringMatching(/digest/) });
  removeReference(local, ref.id, 1);
  const row = libraryDb().prepare("SELECT source_key FROM asset_versions WHERE id=?").get(version)!;
  expect(readFileSync(await blobs.localCopy(String(row.source_key)))).toEqual(bytes);
}, 60_000);

it("resolves both directions of a batch link, keeps its target stable on replay and rejects broken links atomically", () => {
  const local = { ...scope, workspace: "batch" };
  const left = parseReference({ title: "Claim", text: "Hold", part_id: "a", relations: [{ type: "derived_from", id: "@b" }] });
  const right = parseReference({ title: "Take", text: "Replay", part_id: "b", related: ["@a"] });
  const run = (dry = false) => keepReferences(local, [left, right], undefined, undefined, undefined, "batch", dry);
  expect(() => keepReferences(local, [left], undefined, undefined, undefined, "batch")).toThrow(/missing batch part/i);
  expect(savedReferences(local)).toHaveLength(0);
  for (const [a, b] of [run(true), run(), run()]) {
    expect(a.relations?.[0].id).toBe(b.id);
    expect(b.related).toEqual([a.id]);
  }
  const [a, b] = run();
  removeReference(local, b.id, 1);
  expect(run()).toMatchObject([{ id: a.id, relations: [{ id: b.id }] }, { receipt: "deleted" }]);
});

it("reads a legacy store before migration, then backfills only missing chat parts", () => {
  const local = { ...scope, workspace: "older" };
  const chat = { chat: "chat", message: "message" };
  const old = parseReference({ title: "Original", source: "image:id" });
  const [item] = keepReferences(local, [old], undefined, chat);
  const db = new DatabaseSync(path.join(root, "creative-references.sqlite"));
  db.exec("DROP TABLE receipts; DROP TABLE attachments");
  db.close();
  expect(savedReferences(local)[0].id).toBe(item.id);
  expect(keepReferences(local, [old, first], undefined, chat)).toMatchObject([
    { id: item.id, receipt: "existing" }, { receipt: "created" },
  ]);
  expect(savedReferences(local)).toHaveLength(2);
});
