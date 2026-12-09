import { readFile, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { aiFor, completeWithFallback, chosenKey } from "../ai-complete";
import { BACKGROUND_SLOTS } from "../lib/mac-claude";
import { completeVisionWithFallback } from "../ai-vision";
import { parseJsonObject } from "../lib/instagram/vision";
import { findUser, listUsers, LOCAL_USER, type SessionUser } from "../users";
import { projectOf } from "../lib/project-of";
import { stampOf, workspaceContext } from "../lib/workshop/context";
import { homeOf } from "./access";
import { transcriptExcerpt } from "./attach";
import { librarySetting } from "./db";
import { enqueueJob } from "./jobs";
import { clock, RULE } from "./look";
import { ffmpegTo } from "./media/run";
import { indexAsset } from "./query";
import { stretchesOf } from "./stretches";
import { NeedsKey, segmentsOf } from "./transcribe";
import { isAdminActor } from "../my-keys";
import type { Roll } from "./roll";
import { fileSmart } from "./smart";
import { nameShoot, placeOf } from "./shoots";
import { asTurn, turned, turnVersion } from "./turn";

/**
 * The library's `describe` job (tasks/media-library-plan.md, sections 5 and 11): four frames, the title and a
 * transcript excerpt go to the actor's own AI (aiFor: their provider, or their own Anthropic key).
 * No route parks the job as needs_key, never failed and never on someone else's AI. The answer is JSON: a description
 * and tags, stored as the AI's, and in the same answer whether the clip is A-roll or B-roll (roll.ts reads it) and what
 * kind of footage it is in a few plain words (descriptions.kind: the footage profile, lib/workshop/context.ts, counts
 * by it; code decides on `roll`, never on `kind`). The description keeps the stamp of the workspace context it was
 * written under (contextStamp). A human's description stays the one shown (query.ts); human tags keep their source.
 * On unless the library's owner switched it off (settings.describe; db.ts SETTING_DEFAULTS): a big upload says first what it spends.
 */

export const FRAMES = 4;
/** What the usage tally counts a description as: estimate.ts reads its average cost back. */
export const DESCRIBE_LABEL = "Media Library describe";
/** The describe prompt's version, in its context stamp: a change to the prompt that should describe clips again bumps it. */
export const DESCRIBE_VERSION = "describe-2";
const MAX_TAGS = 6;
/** Most of the library's tags a description is shown, most used first. */
const VOCABULARY = 60;

/**
 * What a tag is for: finding this clip among the library's others. Specific things in the workspace's own names, the
 * library's spelling reused, nothing every clip shares (owner, 2026-11-15: "smart tags … adapted from the full context
 * of the media", after a sidebar of "grass field", "cobblestone", "fantasy" and "screen recording 12").
 */
const TAG_RULE =
  "tags are the words someone would search to find this clip among the others in the library: what sets it apart. " +
  "Name the specific thing it shows in the workspace's own words when it has them (a place, a mode, a feature, an event, a product, a kind of shot). " +
  "Never tag what nearly every clip here shares or the workspace's general subject (its genre, the medium, \"gameplay\", \"screen recording\"), " +
  "and never colours, textures, light, mood or words that only describe the look. " +
  "Use a tag from the library's list, spelled the same, when it means the same thing; add a new one only for what the list lacks. " +
  "Lowercase, one to three words each. Fewer good tags beat many; none is fine.";

/** Everything the prompt is built from. There is no field for who is in the clip: no names, no ages. */
export interface DescribeInput {
  title: string;
  transcript?: string;
  frames: number;
  /** the workspace the clip is in (its instructions: what the brand, product or game is), so the AI can name what it sees */
  workspace?: string;
  /** the library's tags (tagsOf) so the answer reuses its words */
  tags?: { clips: number; list: { tag: string; count: number }[] };
  /** in place of pictures: the clip's shot descriptions, in order (a file kept on a Mac described again, describeFromLines) */
  shots?: string[];
  /** in place of pictures, for a clip with no shot descriptions: the description it has now ("" when it has none) */
  was?: string;
  /** the tags the person gave this clip themselves (personTags): true of it */
  own?: string[];
  /** the AI's tags the person took off this clip (personTags): never given again */
  rejected?: string[];
}

/** The tags the person gave this version's clip, and the AI's they took off it (tag_rejections). */
export function personTags(db: DatabaseSync, versionId: string): { own: string[]; rejected: string[] } {
  const at = db.prepare("SELECT asset_id FROM asset_versions WHERE id = ?").get(versionId) as { asset_id: string } | undefined;
  if (!at) return { own: [], rejected: [] };
  const own = (db.prepare("SELECT tag FROM asset_tags WHERE asset_id = ? AND source = 'user' ORDER BY tag").all(at.asset_id) as { tag: string }[]).map((r) => r.tag);
  const rejected = (db.prepare("SELECT tag FROM tag_rejections WHERE asset_id = ? ORDER BY tag").all(at.asset_id) as { tag: string }[]).map((r) => r.tag);
  return { own, rejected };
}

/** Most of a library's learned tag lines a call carries, whole lines only. */
const NOTES_MAX = 2500;

/**
 * What the AI learned from the person's own tags in a library (learn.ts): a line per tag on how to recognise it, read
 * with the workspace's context by every description and shot description, so a tag given to a few clips is given to the
 * others that show it. "" when it has learned none.
 */
export function notesBlock(db: DatabaseSync, libraryId: string): string {
  const rows = db.prepare("SELECT tag, note FROM tag_notes WHERE library_id = ? ORDER BY tag").all(libraryId) as { tag: string; note: string }[];
  const lines: string[] = [];
  let used = 0;
  for (const r of rows) {
    const line = `- ${r.tag}: ${r.note}`;
    if (used + line.length + 1 > NOTES_MAX) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.length ? `\n\nThe person's own tags in this library, and how to recognise each (give the tag, spelled the same, to a clip that shows it):\n${lines.join("\n")}` : "";
}

/** The tags on the library's other clips (not in the trash), most used first, and how many clips it has. */
export function tagsOf(db: DatabaseSync, versionId: string): NonNullable<DescribeInput["tags"]> {
  const of = "SELECT a.library_id AS lib, a.id AS asset FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?";
  const at = db.prepare(of).get(versionId) as { lib: string; asset: string } | undefined;
  if (!at) return { clips: 0, list: [] };
  const { clips } = db.prepare("SELECT COUNT(*) AS clips FROM assets WHERE library_id = ? AND trashed_at IS NULL").get(at.lib) as { clips: number };
  const list = db
    .prepare(
      `SELECT t.tag, COUNT(*) AS count FROM asset_tags t JOIN assets a ON a.id = t.asset_id
       WHERE a.library_id = ? AND a.id <> ? AND a.trashed_at IS NULL AND a.left_hidden_at IS NULL GROUP BY t.tag ORDER BY count DESC, t.tag LIMIT ${VOCABULARY}`,
    )
    .all(at.lib, at.asset) as { tag: string; count: number }[];
  return { clips, list };
}

export interface Described {
  description: string;
  tags: string[];
  /** "a": someone talks to the camera through most of it; "b": anything else. Absent when the answer had none */
  roll?: Roll;
  /** the town, area or venue it was filmed at, when the clip shows or says its name (shoots.ts names its shoot by it) */
  place?: string;
  /** what the footage is, in one to three plain words ("gameplay", "screen recording", "talking head") */
  kind?: string;
  /** clockwise degrees the frames need to stand upright (a phone filmed sideways, a screen recorded on its side); absent = upright */
  turn?: 90 | 180 | 270;
}

export function describePrompt(input: DescribeInput): { system: string; user: string } {
  // described with no picture (shots, was): nothing is asked of frames, and neither its turn nor its roll, which stay
  const words = !!input.shots || input.was !== undefined;
  return {
    system:
      "You describe one clip in a creator's media library so they can find it later by searching and editing. Say what is seen and heard: " +
      `the setting, what happens, objects, shot type/framing, any visible camera movement or flow from start to end (e.g. pushing in, pulling out, panning, static, close → wide), and mood. ${RULE} Answer with JSON only.`,
    user: [
      ...(input.workspace
        ? [`The workspace this clip belongs to. Use it to name what is seen (the product, the game, its places and features) when ${words ? "its words show it; never add what they don't say" : "the frames show it; never add what they don't show"}:\n${input.workspace}`]
        : []),
      `Title: ${input.title}`,
      ...(input.own?.length
        ? [`The person tagged this clip themselves: ${input.own.join(", ")}. These are true of it: name what they name in the description where ${words ? "its words" : "the frames"} show it, and leave them out of tags.`]
        : []),
      ...(input.rejected?.length ? [`The person took these tags off this clip, so it doesn't show them: ${input.rejected.join(", ")}. Never give them.`] : []),
      input.transcript ? `What is said (excerpt):\n${input.transcript}` : "Nothing is transcribed.",
      input.shots
        ? `There are no pictures this time. What is seen in the clip, shot by shot, in order:\n${input.shots.join("\n")}`
        : input.was !== undefined
          ? `There are no pictures this time.${input.was ? ` The description it has now: keep what it says is seen. Where the workspace makes it certain what a thing is, name it in the workspace's words as a plain statement; where it doesn't, leave the words as they are. Add nothing it doesn't say:\n${input.was}` : " Describe it from its title and what is said."}`
        : input.frames > 1
          ? `The ${input.frames} pictures are frames from the start to the end of the clip, in order.`
          : "The picture is the whole clip: a photo, or a clip too short for more.",
      ...(words
        ? []
        : [
            'turn is how many degrees clockwise the pictures must be turned to stand upright: 0 when they already are; 90, 180 or 270 only when clearly sideways or upside down (writing, a game\'s or an app\'s screen, the horizon, people standing or sitting all read on their side).',
            'roll is "a" when a person delivers lines or talks through most of the clip — to the camera, to someone beside it, or reading a script, notes or phone into a mic — OR when it is a talking-head setup, false start, or speaker checking/reading their phone or notes between takes (a talking take, never cutaway B-roll); else "b" (scenery, action, details, silent or ambient shots, people going about an activity).',
            PLACE_RULE,
          ]),
      TAG_RULE,
      ...(input.tags?.list.length
        ? [`Tags already in this library of ${input.tags.clips} clips (tag: clips it is on): ${input.tags.list.map((t) => `${t.tag}: ${t.count}`).join(", ")}`]
        : []),
      `Answer as {"description": "two or three plain sentences", "tags": ["up to ${MAX_TAGS} tags"], ${words ? "" : '"roll": "a" or "b", "turn": 0, "place": "a place name or empty", '}${KIND_ANSWER}}`,
    ].join("\n\n"),
  };
}

/** Where it was filmed, by name only: the shoot's folder is named by it (shoots.ts), never by a room or a thing in it. */
const PLACE_RULE =
  "place is the town, city, island, beach, park or venue this was filmed at, only when the frames, the workspace or what is said show its name (a sign, a landmark, a name spoken); " +
  'a proper name, one to four words. Never a room, a vehicle or a kind of place ("kitchen", "car", "beach", "supermarket"): when no name shows, leave it empty.';

const KIND_ANSWER = '"kind": "what the footage is, in one to three plain lowercase words, for example gameplay, screen recording, talking head, product close-ups, drone footage"';

/** One to three plain words, lowercase; anything longer or odd is no kind. */
const kindOf = (v: unknown): string | undefined => {
  if (typeof v !== "string") return undefined;
  const k = v.trim().toLowerCase().replace(/\s+/g, " ");
  return k && k.length <= 40 && k.split(" ").length <= 3 && /^[\p{L}\p{N} '&/-]+$/u.test(k) ? k : undefined;
};

/** The answer's description and tags; any other key the model adds is dropped. */
export function parseDescribe(text: string): Described {
  const o = parseJsonObject(text);
  const description = typeof o.description === "string" ? o.description.trim().slice(0, 1000) : "";
  if (!description) throw new Error("The AI returned no description");
  const tags = Array.isArray(o.tags)
    ? [...new Set(o.tags.filter((t): t is string => typeof t === "string").map((t) => t.trim().toLowerCase().slice(0, 40)).filter(Boolean))].slice(0, MAX_TAGS)
    : [];
  const place = placeOf(o.place);
  const kind = kindOf(o.kind);
  const turn = typeof o.turn === "number" ? asTurn(o.turn) : 0;
  return { description, tags, ...(o.roll === "a" || o.roll === "b" ? { roll: o.roll } : {}), ...(place ? { place } : {}), ...(turn ? { turn } : {}), ...(kind ? { kind } : {}) };
}

/** Most of the workspace's context a description carries: it rides every clip's call. */
export const WORKSPACE_MAX = 6000;

/**
 * The context of the workspace a version's library is in (its instructions and what each of its context files is,
 * lib/workshop/context.ts) in WORKSPACE_MAX, then what the AI learned from the person's tags there (notesBlock), or ""
 * when there is neither. A library from before workspaces is the first brand's. Every description and shot description
 * is written and stamped with this.
 */
export async function workspaceOf(db: DatabaseSync, versionId: string): Promise<string> {
  const id = await workspaceIdOf(db, versionId);
  const lib = db.prepare("SELECT a.library_id AS id FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?").get(versionId) as { id: string } | undefined;
  const ws = id ? await workspaceContext(id, WORKSPACE_MAX) : "";
  const notes = lib ? notesBlock(db, lib.id) : "";
  // with no notes it is the workspace's context exactly: the stamps written before stay the same
  return ws ? ws + notes : notes.trimStart();
}

/** The id of the workspace a version's library is in (as workspaceOf reads it), or undefined when its owner has none. */
export async function workspaceIdOf(db: DatabaseSync, versionId: string): Promise<string | undefined> {
  const lib = db.prepare("SELECT a.library_id AS id FROM asset_versions v JOIN assets a ON a.id = v.asset_id WHERE v.id = ?").get(versionId) as { id: string } | undefined;
  return lib ? libraryWorkspaceId(db, lib.id) : undefined;
}

/** The workspace a library belongs to (its projectId, else its owner's first), as workspaceIdOf reads it for a version. */
export async function libraryWorkspaceId(db: DatabaseSync, libraryId: string): Promise<string | undefined> {
  const row = db.prepare("SELECT workspace_id AS home, json_extract(settings, '$.projectId') AS ws FROM libraries WHERE id = ?").get(libraryId) as
    | { home: string; ws: string | null }
    | undefined;
  if (!row) return undefined;
  const owner = [...listUsers().map((u) => u.username), LOCAL_USER.username].find((u) => homeOf(u) === row.home) ?? row.home;
  const of = await projectOf({ username: owner } as SessionUser);
  return of ? of(row.ws ?? undefined) : undefined;
}

/** Most of a clip's shot descriptions a description written from them reads, spread over the clip. */
const SHOTS_READ = 80;

/**
 * A version described again with no picture, under the workspace's context as it is now: for a file kept on a Mac,
 * whose stills went with its first description. It is written from its shot descriptions; one with none (a short clip,
 * a talking take) from the description it has and what is said, so a clip described before the workspace named its
 * subject is named as the workspace names it, and nothing is added that its words don't say. The clip keeps its turn,
 * its roll and its folder. False when it has no words at all to read.
 */
export async function describeFromLines(db: DatabaseSync, versionId: string, actor: string | null): Promise<boolean> {
  const all = stretchesOf(db, versionId).filter((s) => s.text);
  const segments = segmentsOf(db, versionId);
  // what the AI wrote before, and the roll it gave: the roll stays, since nothing is seen this time
  const was = db.prepare("SELECT text, roll FROM descriptions WHERE version_id = ? AND source = 'ai'").get(versionId) as { text: string; roll: Roll | null } | undefined;
  if (!all.length && !segments.length && !was?.text) return false;
  if (!actor) throw new NeedsKey("No one to run this as: queue it again from the library");
  // their own Anthropic key where they switched descriptions to it, as the description from frames goes (describeVersion)
  const route = chosenKey(actor, "library", DESCRIBE_LABEL) || aiFor(whoFor(actor), "library", DESCRIBE_LABEL);
  if (route.off) throw new NeedsKey(route.off);
  const onMac = !!route.only?.includes("mac");
  const lines = all.length <= SHOTS_READ ? all : Array.from({ length: SHOTS_READ }, (_, k) => all[Math.floor((k * all.length) / SHOTS_READ)]!);
  const { title } = db.prepare("SELECT a.title FROM assets a JOIN asset_versions v ON v.asset_id = a.id WHERE v.id = ?").get(versionId) as { title: string };
  const workspace = await workspaceOf(db, versionId);
  const { system, user } = describePrompt({
    title,
    ...(workspace ? { workspace } : {}),
    ...personTags(db, versionId),
    frames: 0,
    ...(lines.length ? { shots: lines.map((l) => `${clock(l.a)}–${clock(l.b)} ${l.text}`) } : { was: was?.text ?? "" }),
    ...(segments.length ? { transcript: transcriptExcerpt(segments) } : {}),
    tags: tagsOf(db, versionId),
  });
  const { turn: _, roll: __, ...value } = await completeWithFallback(system, user, undefined, parseDescribe, onMac ? { ...route, mac: { ...route.mac, background: true } } : route);
  saveDescribed(db, versionId, { ...value, ...(was?.roll ? { roll: was.roll } : {}) }, route.mac?.provider?.instance ?? (onMac ? "mac" : "anthropic"), stampOf(workspace, DESCRIBE_VERSION));
  // its words changed: the library's smart folders judge it again, as after a description from frames
  await fileSmart(db, versionId, whoFor(actor), workspace).catch(() => 0);
  return true;
}

/** "<version>:<stamp>" asked to be described again: once a context, so one that can't be written isn't asked on every look. */
const refreshed = new Set<string>();

/**
 * Has the AI's description of a version written again when it was written under another workspace context than now's
 * (or by an older describe prompt): the library's describe job, queued as `actor`. Asked when an edit uses the file and
 * when someone who may change the clip opens it, once per context (tasks/flywheel/PLAN.md D12: when used, never a
 * whole library). A description from before stamps counts as written with no context: it is stale once the workspace
 * has some. A file kept on a Mac is described with no picture, from its words (describeFromLines). True when it queued
 * one.
 */
export async function refreshDescription(db: DatabaseSync, versionId: string, actor: string | null): Promise<boolean> {
  const r = db
    .prepare(
      "SELECT a.library_id, d.stamp FROM asset_versions v JOIN assets a ON a.id = v.asset_id JOIN descriptions d ON d.version_id = v.id AND d.source = 'ai' WHERE v.id = ?",
    )
    .get(versionId) as { library_id: string; stamp: string | null } | undefined;
  if (!r || !librarySetting(r.library_id, "describe")) return false;
  const now = stampOf(await workspaceOf(db, versionId), DESCRIBE_VERSION);
  if ((r.stamp ?? stampOf("", DESCRIBE_VERSION)) === now || refreshed.has(`${versionId}:${now}`)) return false;
  refreshed.add(`${versionId}:${now}`);
  enqueueJob(db, r.library_id, versionId, "describe", actor, true);
  return true;
}

/** Frame times spread over the clip (the middle of each quarter); one frame for a still or a very short clip. */
export const frameTimes = (duration: number) => (duration > 1 ? Array.from({ length: FRAMES }, (_, i) => (duration * (i + 0.5)) / FRAMES) : [0]);

/**
 * The stills a description shows the AI, cut from `src` turned `turn` degrees into `dir`: here where the server runs the
 * job, on a computer otherwise (work/library.ts). Each is added to `into` as it is made, so a failed cut leaves none behind.
 */
export async function cutStills(src: string, duration: number, turn: number, dir: string, into: string[] = []): Promise<string[]> {
  for (const t of frameTimes(duration)) {
    const file = path.join(dir, `describe-${randomUUID()}.jpg`);
    into.push(file);
    // no seek to the start: asked for second 0, FFmpeg hands back none of a photo's one frame
    await ffmpegTo(file, [...(t > 0 ? ["-ss", String(t)] : []), "-i", src, "-frames:v", "1", "-vf", turned(turn, "scale=512:-2"), "-q:v", "4"]);
  }
  return into;
}

/** The job's AI caller: the platform admin (or the solo install's own account) as admin, anyone else as themselves. */
export const whoFor = (actor: string) => ({ username: actor, role: isAdminActor(actor) ? ("admin" as const) : (findUser(actor)?.role ?? "user") });

/** Stores the AI's description, kind and tags for a version (with the context `stamp` it was written under) and rewrites the asset's search row, in one transaction. */
export function saveDescribed(db: DatabaseSync, versionId: string, d: Described, provider: string, stamp?: string): void {
  const { asset_id } = db.prepare("SELECT asset_id FROM asset_versions WHERE id = ?").get(versionId) as { asset_id: string };
  db.exec("BEGIN");
  try {
    // the clip's description before this one (this version's, else its newest), with the tags it gave
    const was = db
      .prepare(
        "SELECT d.tags FROM descriptions d JOIN asset_versions v ON v.id = d.version_id WHERE v.asset_id = ? AND d.source = 'ai' ORDER BY d.version_id = ? DESC, d.created_at DESC LIMIT 1",
      )
      .get(asset_id, versionId) as { tags: string | null } | undefined;
    // the tags that description gave go with it. A clip never described here keeps every tag it has: the ones it was
    // brought in with (an archive's own, kept as the AI's) say who and what is in it, and no description of ours made them
    // one written before its tags were kept with it takes none back: which of the clip's tags it gave is not known, and
    // taking them all took the ones the clip was brought in with
    if (was?.tags) db.prepare("DELETE FROM asset_tags WHERE asset_id = ? AND source = 'ai' AND tag IN (SELECT value FROM json_each(?))").run(asset_id, was.tags);
    const add = db.prepare("INSERT OR IGNORE INTO asset_tags (asset_id, tag, source) VALUES (?, ?, 'ai')");
    // never one the person took off this clip, nor the person's own in other letters
    const no = new Set(
      (db.prepare("SELECT lower(tag) AS t FROM tag_rejections WHERE asset_id = ? UNION SELECT lower(tag) FROM asset_tags WHERE asset_id = ?").all(asset_id, asset_id) as { t: string }[]).map((r) => r.t),
    );
    const given = d.tags.filter((t) => !no.has(t.toLowerCase()) && add.run(asset_id, t).changes > 0);
    db.prepare("INSERT OR REPLACE INTO descriptions (version_id, source, text, provider, created_at, roll, kind, stamp, tags) VALUES (?, 'ai', ?, ?, ?, ?, ?, ?, ?)").run(
      versionId,
      d.description,
      provider,
      Date.now(),
      d.roll ?? null,
      d.kind ?? null,
      stamp ?? null,
      JSON.stringify(given),
    );
    indexAsset(db, asset_id);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/** Library descriptions running on a connected AI right now. ponytail: one count for every computer; per computer if one person pairs several */
let onProvider = 0;

/**
 * A turn for one description as `actor`: their own Anthropic key takes many at once; a connected AI takes its
 * background slots (mac-claude.ts), so a job's time is its own and the estimate can read it. Null when the AI is full
 * (the job waits in the queue); else the function that gives the turn back.
 */
export function describeSlot(actor: string | null): (() => void) | null {
  const free = () => {};
  if (!actor || chosenKey(actor, "library", DESCRIBE_LABEL) || !aiFor(whoFor(actor), "library", DESCRIBE_LABEL).only?.includes("mac")) return free;
  if (onProvider >= BACKGROUND_SLOTS) return null;
  onProvider++;
  let back = false;
  return () => {
    if (!back) onProvider--;
    back = true;
  };
}

/**
 * Describes one version as its job's actor: the route first (no frame is cut without one), then the frames and the AI.
 * Their own Anthropic key goes first where they switched descriptions to it (preferKey: bulk work runs many at once on it).
 */
/** `made`: stills already made (a file indexed on a Mac, on-mac.ts): used as they are, and left for the caller to delete. */
export async function describeVersion(db: DatabaseSync, versionId: string, src: string, duration: number, actor: string | null, scratch: string, made?: string[]): Promise<void> {
  // a job with no actor runs as nobody: never on the server's own providers
  if (!actor) throw new NeedsKey("No one to run this as: queue it again from the library");
  const who = whoFor(actor);
  const route = aiFor(who, "library", DESCRIBE_LABEL);
  if (route.off) throw new NeedsKey(route.off);
  const { title } = db.prepare("SELECT a.title FROM assets a JOIN asset_versions v ON v.asset_id = a.id WHERE v.id = ?").get(versionId) as { title: string };
  const segments = segmentsOf(db, versionId);
  // the frames are cut turned as the clip is now (stills a Mac made are not), so the AI's turn adds to that
  const probe = db.prepare("SELECT probe FROM asset_versions WHERE id = ?").get(versionId) as { probe: string | null } | undefined;
  const base = made ? 0 : asTurn((JSON.parse(probe?.probe ?? "{}") as { turn?: number }).turn);
  const files: string[] = [];
  try {
    if (made) files.push(...made);
    else await cutStills(src, duration, base, scratch, files);
    const images = await Promise.all(files.map(async (f) => ({ jpegBase64: (await readFile(f)).toString("base64") })));
    const workspace = await workspaceOf(db, versionId);
    const { system, user } = describePrompt({
      title,
      ...(workspace ? { workspace } : {}),
      ...personTags(db, versionId),
      frames: images.length,
      ...(segments.length ? { transcript: transcriptExcerpt(segments) } : {}),
      tags: tagsOf(db, versionId),
    });
    const { value, provider } = await completeVisionWithFallback(system, user, images, undefined, parseDescribe, who, { label: DESCRIBE_LABEL, background: true, preferKey: true, job: "library" });
    // the stamp of the text this call sent: the workspace may have changed while the AI answered
    saveDescribed(db, versionId, value, provider, stampOf(workspace, DESCRIBE_VERSION));
    if (value.turn) await turnVersion(db, versionId, base + value.turn);
    // the library's smart folders judge it (smart.ts); its shoot (filed at its probe, shoots.ts) takes the place it names
    await fileSmart(db, versionId, who, workspace).catch(() => 0);
    if (value.place) nameShoot(db, versionId, value.place);
  } finally {
    if (!made) await Promise.all(files.map((f) => rm(f, { force: true })));
  }
}
