// the ending is written out: scripts/pack-check.ts runs this file with plain Node, which resolves no bare "./tools"
import { HOME_TILES, HOME_TILE_NAMES, type HomeTile } from "./tools.ts";

/**
 * Packs: one JSON file anyone can make in the app ("Share as pack") or by hand, and install into their account.
 * Shared by the API and the browser.
 *
 * A pack carries material (frameworks, caption styles, design systems) and may carry instructions that go on top of
 * the app's own prompts at a named slot. The user's own words win over a pack's, and the app's safety steps are never
 * a slot. The format is the same everywhere packs are made; this app installs frameworks, caption styles and
 * instructions, and leaves design systems alone (an animation style is its own, smaller thing: contracts/editor-styles.ts).
 */

/** Where a pack's instructions are added, in the words its prompt says it with. Each is one prompt that exists today. */
export const PACK_SLOTS = {
  "workshop.write": "writing and editing pieces",
  "workshop.review": "the follower read and the fact check",
  "analyzer.ideas": "ideas and tags from posts",
  "captions.lines": "where captions break into lines",
  "editor.script": "the script",
  "editor.cards": "the animated cards",
} as const;
export type PackSlot = keyof typeof PACK_SLOTS;
export const isPackSlot = (s: string): s is PackSlot => Object.hasOwn(PACK_SLOTS, s);
/** The Home tool each slot belongs to: its pack items and skills are listed on that tool's page (Settings → Tools). */
export const SLOT_TOOL = {
  "workshop.write": "workshop",
  "workshop.review": "workshop",
  "analyzer.ideas": "instagram",
  "captions.lines": "captions",
  "editor.script": "editor",
  "editor.cards": "editor",
} satisfies Record<PackSlot, HomeTile>;
/** A slot's name on screen after its tool's: one noun, so the title stays within three words. */
const SLOT_SPOT: Record<PackSlot, string> = {
  "workshop.write": "writing",
  "workshop.review": "checks",
  "analyzer.ideas": "ideas",
  "captions.lines": "lines",
  "editor.script": "scripts",
  "editor.cards": "cards",
};
/** The slot's name on screen: "Editor scripts". */
export const slotTitle = (s: PackSlot): string => `${HOME_TILE_NAMES[SLOT_TOOL[s]]} ${SLOT_SPOT[s]}`;

/**
 * Where a skill from a pack or a plug-in may go: a job that reads text and has no tools on anyone's computer. Never the
 * assistant, and never the Workshop's writing turn (an agent with a folder on the person's Mac): only a person's own
 * skills go there (contracts/skills.ts). editor.cards is read by nothing yet. editor.script: only for an edit whose
 * editing style names the skill.
 */
export const PACK_SKILL_SLOTS = ["workshop.review", "analyzer.ideas", "captions.lines", "editor.script"] as const satisfies readonly PackSlot[];
export type PackSkillSlot = (typeof PACK_SKILL_SLOTS)[number];
export const isPackSkillSlot = (s: unknown): s is PackSkillSlot => (PACK_SKILL_SLOTS as readonly unknown[]).includes(s);

/** A skill a pack or a plug-in carries: named reference text for one place. Read as data, never run. */
export interface PackSkill {
  /** Opaque publisher-assigned identifier, stable when the author edits the name. */
  id?: string;
  slot: PackSkillSlot;
  name: string;
  /** One line on what it is for, shown to the person. */
  when?: string;
  text: string;
}

/** How a skill is told apart from the others of its pack or plug-in (and how an editing style names it). */
export const skillNameKey = (name: string): string =>
  name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "untitled";

export type PackFrameworkRole = "narrative" | "persuasion" | "argument";

export interface PackFramework {
  name: string;
  role: PackFrameworkRole;
  summary: string;
  steps: string[];
  whenToUse: string;
  pairsWith?: string;
  example?: string;
}

export interface PackCaptionStyle {
  name: string;
  kind: "caption" | "text";
  style: Record<string, unknown>;
}

/** A design system for the AI Editor: its tokens, its guide and, optionally, a motion kit (code, see `level`). */
export interface PackDesignSystem {
  name: string;
  title: string;
  tokens: Record<string, unknown>;
  guide: string;
  kit?: string | { shared: string; kinds: Record<string, string> };
}

export interface PackManifest {
  /** Lowercase letters, digits and dashes. */
  id: string;
  name: string;
  /** Strict semver x.y.z. */
  version: string;
  author: string;
  /** SPDX id or a short licence name; required. */
  license: string;
  description: string;
  /** Who it's for: "fitness", "B2B", "parenting"… free text, for search. */
  niche?: string;
  homepage?: string;
  /** What the pack's items need the app to allow (PACK_PERMISSIONS). Declared here, shown before install. */
  permissions?: PackPermission[];
}

/** A colour grade in ASC CDL form. The AI editor applies it in the preview and writes it into the OTIO for Resolve. */
export interface PackGrade {
  name: string;
  title: string;
  cdl: {
    slope: [number, number, number];
    offset: [number, number, number];
    power: [number, number, number];
    saturation: number;
  };
}

/** Enhancers a voice mix may name. The public app runs them with the person's own key; a plug-in can add more. */
export const VOICE_ENHANCERS = ["off", "nvidia", "elevenlabs"] as const;
export type VoiceEnhancer = (typeof VOICE_ENHANCERS)[number];

/** Loudness targets for the edit: the voice, and optionally a music bed under it. No bed = level only. */
export interface PackVoiceMix {
  name: string;
  title: string;
  voiceLufs: number;
  bedLufs?: number;
  enhancer: VoiceEnhancer;
}

/**
 * A sound-effects library. The file bytes are not in the pack; each sound is listed by id, category and title, and
 * the set's licence applies to all of them. Fetching the files is a later install step.
 */
export interface PackSfxSet {
  name: string;
  title: string;
  license: string;
  source?: string;
  sounds: { id: string; category: string; title: string }[];
}

/**
 * A DaVinci Resolve bridge a device may switch on. While an installed pack has one, the account's Macs may take the
 * resolve step (api/devices.ts claim, contracts/devices.ts RESOLVE_KIND); without it the helper stays off.
 */
export interface PackResolve {
  name: string;
  title: string;
  /** Lowest Resolve version the bridge is tested with, "major.minor". */
  minVersion: string;
  platform: "macos";
}

/**
 * Pack items the core cannot install itself. A plug-in installs each kind through its installer (api/lib/plugin.ts
 * packItems); without one, the pack's copies are held on the installed record (`held`) and shown as needing a plug-in.
 */
export const PACK_ITEM_KINDS = ["designSystems"] as const;
export type PackItemKind = (typeof PACK_ITEM_KINDS)[number];

/** Design systems an install kept but did not put in place: `needs` says what would install them. */
export interface HeldDesignSystems {
  /** "plug-in": this server has no installer for them. "admin": an installer exists and only an admin's install runs it. */
  needs: "plug-in" | "admin";
  items: PackDesignSystem[];
}

/** Each slot names one item of this pack; the editor uses it when the person chooses nothing. */
export interface PackEditorDefaults {
  designSystem?: string;
  grade?: string;
  voiceMix?: string;
  sfxSet?: string;
}

/** The editor items a pack can carry (all level 0 except a design system's motion kit). */
export interface PackEditorItems {
  grades?: PackGrade[];
  voiceMixes?: PackVoiceMix[];
  sfxSets?: PackSfxSet[];
  resolve?: PackResolve[];
  editorDefaults?: PackEditorDefaults;
}

/**
 * What a pack's items need the app to allow. A pack declares them in its manifest; checkPack refuses a pack whose
 * items need one it did not declare. motion-kit is the drawing code of a design system (level 1).
 */
export const PACK_PERMISSIONS = ["grade", "voice", "sfx", "resolve", "motion-kit"] as const;
export type PackPermission = (typeof PACK_PERMISSIONS)[number];

/**
 * A Home layout: the tiles its maker switched off under Settings → Tools, from the app's own list (contracts/tools.ts
 * HOME_TILES). It is a list of choices and nothing else: it can't add a tile, name a page or change who may open a
 * tool. Installing a pack never changes Home; the person presses Use on Home, and every switch stays theirs after.
 */
export interface PackHome {
  hidden: HomeTile[];
}

export interface Pack extends PackManifest, PackEditorItems {
  format: 1;
  home?: PackHome;
  instructions?: Partial<Record<PackSlot, string>>;
  skills?: PackSkill[];
  frameworks?: PackFramework[];
  captionStyles?: PackCaptionStyle[];
  designSystems?: PackDesignSystem[];
}

/**
 * What a pack may do when it runs. 0 = text and data only. 1 = carries drawing code (a motion kit), which
 * only ever runs in the editor's sandboxed Chrome on the user's Mac. Level 2 (full programs) isn't accepted yet.
 */
export type PackLevel = 0 | 1;

/** One installed pack in a person's account (api/lib/packs.ts). */
export interface InstalledPack extends PackManifest, PackEditorItems {
  installedAt: number;
  updatedAt: number;
  level: PackLevel;
  /** Older installs predate source tracking. File imports never subscribe to a catalog listing. */
  source?: "catalog" | "file";
  /** Fingerprints of the catalog and publisher this download came from. */
  catalog?: { site: string; publisher: string };
  /** The account opted in for this download. Never read from the published pack. */
  autoUpdate?: boolean;
  /** Only these projects get the pack's instructions; missing or empty = every project. */
  projectIds?: string[];
  /** @deprecated read as `projectIds: [projectId]` (installs from before several projects could be picked). */
  projectId?: string;
  /** Projects that switched the pack's instructions off. */
  off: string[];
  instructions: Partial<Record<PackSlot, string>>;
  /** localKey preserves existing switches and editing styles, including older name-based references. */
  skills?: (PackSkill & { localKey?: string })[];
  /** The pack's Home layout, kept so Use on Home can apply it (never applied by install or update). */
  home?: PackHome;
  /** What install copied into the account, so update and remove find it again. */
  items: { frameworks: string[]; presets: string[]; designSystems?: string[] };
  /** Items the pack carries that this install did not put in place (see HeldDesignSystems). */
  held?: { designSystems?: HeldDesignSystems };
  /** Set when the community catalog pulled this pack; the app warns and stops using its instructions. */
  delisted?: string;
  /** One of the team's default packs (api/lib/packs.ts DEFAULT_PACKS), installed for the account automatically. */
  default?: boolean;
}

/** Where an installed copy came from: set on frameworks and presets. */
export interface PackOrigin {
  pack: string;
  version: string;
}

export const PACK_LIMITS = {
  bytes: 1_000_000,
  instructionChars: 2_000,
  /** Skills in one pack, and characters in one (a person's own may be longer: contracts/skills.ts). */
  skills: 8,
  skillChars: 4_000,
  frameworks: 60,
  steps: 12,
  captionStyles: 40,
  designSystems: 5,
  guideChars: 20_000,
  kitChars: 300_000,
  editorItems: 40,
  sounds: 300,
} as const;

const ID = /^[a-z0-9][a-z0-9-]{1,47}$/;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SYSTEM_NAME = /^[a-z0-9][a-z0-9-]{1,29}$/;
const ROLES: PackFrameworkRole[] = ["narrative", "persuasion", "argument"];

/**
 * Phrasing that tries to take over the AI instead of guiding the writing. Pack instructions are text the AI reads
 * with the access the run already has, so this is a review aid, not the safety boundary.
 */
const TAKEOVER = [
  /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|system|other|all)\b[^.\n]{0,20}\b(instructions?|rules?|prompts?|messages?)/i,
  /\bsystem prompt\b/i,
  /\byou are (now|no longer)\b/i,
  /\b(api[ _-]?keys?|passwords?|secrets?|credentials?|\.env)\b/i,
  /\b(send|upload|post|exfiltrate|forward)\b[^.\n]{0,40}\b(to|at)\b[^.\n]{0,20}\b(url|server|webhook|endpoint|address)\b/i,
];
const LINK = /\bhttps?:\/\/|\bwww\.|\b[a-z0-9-]+\.(com|net|org|io|ai|dev|app|xyz|ru|cn)\b/i;

const str = (v: unknown, max: number): string | null =>
  typeof v === "string" && v.trim() && v.length <= max ? v.trim() : null;
const opt = (v: unknown, max: number): string | undefined | null =>
  v === undefined || v === null || v === "" ? undefined : str(v, max);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const itemName = (v: unknown): string | null => (typeof v === "string" && SYSTEM_NAME.test(v) ? v : null);
const inRange = (v: unknown, lo: number, hi: number): number | null => (typeof v === "number" && v >= lo && v <= hi ? v : null);
const triple = (v: unknown, lo: number, hi: number): [number, number, number] | null =>
  Array.isArray(v) && v.length === 3 && v.every((n) => inRange(n, lo, hi) !== null) ? (v as [number, number, number]) : null;

/**
 * A caption style's values are written into the subtitle file and the page's styles as they are (the font's name goes
 * on a line of its own format), so each is one plain value: a number, on/off, or text of one line. Nothing nested, and
 * no line break or control character that could start a line of its own there.
 */
const plainStyle = (style: Record<string, unknown>): boolean => {
  const values = Object.values(style);
  // eslint-disable-next-line no-control-regex
  return values.length <= 60 && values.every((v) => typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)) || (typeof v === "string" && v.length <= 200 && !/[\u0000-\u001f\u007f{}\\]/.test(v)));
};

/** Each entry of a list field goes through `fn`; a field that isn't a list, or is too long, is one problem. */
function eachItem<T>(raw: Record<string, unknown>, key: string, problems: string[], fn: (item: Record<string, unknown>, at: string) => T | null): T[] {
  const out: T[] = [];
  const list = raw[key];
  if (list === undefined) return out;
  if (!Array.isArray(list) || list.length > PACK_LIMITS.editorItems) {
    problems.push(`"${key}": a list of up to ${PACK_LIMITS.editorItems}`);
    return out;
  }
  list.forEach((item, i) => {
    const at = `${key}[${i}]`;
    if (!isObj(item)) { problems.push(`${at}: an object`); return; }
    const v = fn(item, at);
    if (v) out.push(v);
  });
  return out;
}

/** Problems in one piece of instruction text; empty = fine. */
export function instructionProblems(text: string, max: number = PACK_LIMITS.instructionChars): string[] {
  const out: string[] = [];
  if (text.length > max) out.push(`longer than ${max.toLocaleString("en-US")} characters`);
  if (LINK.test(text)) out.push("has a link or web address");
  if (TAKEOVER.some((re) => re.test(text))) out.push("tries to change the AI's own instructions or asks for secrets");
  return out;
}

const ONE_LINE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/**
 * One skill from a pack or a plug-in, as it is kept, or what is wrong with it. The same checks as instructions (no link,
 * no takeover wording) on its name, its line and its text, and a place that is never the assistant.
 */
export function checkPackSkill(raw: unknown, at: string): { skill: PackSkill } | { problems: string[] } {
  if (!isObj(raw)) return { problems: [`${at}: an object`] };
  const problems: string[] = [];
  const id = raw.id;
  if (id !== undefined && (typeof id !== "string" || !/^[a-z0-9-]{1,40}$/.test(id))) problems.push(`${at}.id: use up to 40 lowercase letters, digits or dashes`);
  const slot = raw.slot;
  if (slot === "assistant") problems.push(`${at}.slot: a shared skill never goes to the assistant`);
  else if (slot === "workshop.write") problems.push(`${at}.slot: a shared skill never goes to the Content Workshop's writing (only your own skills go there)`);
  else if (!isPackSkillSlot(slot)) problems.push(`${at}.slot: one of ${PACK_SKILL_SLOTS.join(", ")}`);
  const name = str(raw.name, 60);
  if (!name || ONE_LINE.test(name)) problems.push(`${at}.name: required, one line of up to 60 characters`);
  const when = opt(raw.when, 160);
  if (when === null || (when && ONE_LINE.test(when))) problems.push(`${at}.when: one line of up to 160 characters`);
  const text = typeof raw.text === "string" ? raw.text.replace(/\r\n?/g, "\n").trim() : "";
  if (!text) problems.push(`${at}.text: required`);
  for (const t of [name, when, text]) for (const p of t ? instructionProblems(t, PACK_LIMITS.skillChars) : []) problems.push(`${at}: ${p}`);
  if (problems.length) return { problems: [...new Set(problems)] };
  return { skill: { ...(typeof id === "string" && { id }), slot: slot as PackSkillSlot, name: name!, ...(when ? { when } : {}), text } };
}

export interface PackCheck {
  ok: boolean;
  pack?: Pack;
  level?: PackLevel;
  problems: string[];
}

/**
 * The automated checks every pack goes through: on install, on Share as pack and in `pnpm pack:check`. Returns a clean
 * copy (only the fields we know, trimmed) so nothing unexpected rides along into the account.
 */
export function checkPack(raw: unknown): PackCheck {
  const problems: string[] = [];
  if (!isObj(raw)) return { ok: false, problems: ["Not a pack: expected a JSON object"] };
  if (JSON.stringify(raw).length > PACK_LIMITS.bytes) problems.push(`Bigger than ${PACK_LIMITS.bytes / 1_000_000} MB`);
  if (raw.format !== 1) problems.push('"format" must be 1');

  const id = typeof raw.id === "string" && ID.test(raw.id) ? raw.id : null;
  if (!id) problems.push('"id": lowercase letters, digits and dashes, 2–48 long');
  const version = typeof raw.version === "string" && SEMVER.test(raw.version) ? raw.version : null;
  if (!version) problems.push('"version": x.y.z, like 1.0.0');
  const name = str(raw.name, 60);
  if (!name) problems.push('"name": required, up to 60 characters');
  const author = str(raw.author, 60);
  if (!author) problems.push('"author": required, up to 60 characters');
  const license = str(raw.license, 40);
  if (!license) problems.push('"license": required (for example MIT or CC-BY-4.0)');
  const description = str(raw.description, 300);
  if (!description) problems.push('"description": required, up to 300 characters');
  const niche = opt(raw.niche, 40);
  if (niche === null) problems.push('"niche": up to 40 characters');
  const homepage = opt(raw.homepage, 200);
  if (homepage === null || (homepage && !/^https:\/\//.test(homepage))) problems.push('"homepage": an https:// address');

  const instructions: Partial<Record<PackSlot, string>> = {};
  if (raw.instructions !== undefined) {
    if (!isObj(raw.instructions)) problems.push('"instructions": an object of slot → text');
    else
      for (const [slot, text] of Object.entries(raw.instructions)) {
        if (!isPackSlot(slot)) { problems.push(`instructions: unknown slot "${slot}" (known: ${Object.keys(PACK_SLOTS).join(", ")})`); continue; }
        if (typeof text !== "string" || !text.trim()) { problems.push(`instructions.${slot}: text required`); continue; }
        for (const p of instructionProblems(text)) problems.push(`instructions.${slot}: ${p}`);
        instructions[slot] = text.trim();
      }
  }

  const skills: PackSkill[] = [];
  if (raw.skills !== undefined) {
    if (!Array.isArray(raw.skills) || raw.skills.length > PACK_LIMITS.skills) problems.push(`"skills": a list of up to ${PACK_LIMITS.skills}`);
    else
      raw.skills.forEach((s, i) => {
        const r = checkPackSkill(s, `skills[${i}]`);
        if ("problems" in r) return problems.push(...r.problems);
        if (r.skill.id && skills.some(x => x.id === r.skill.id)) return problems.push(`skills[${i}].id: another skill in this pack has that id`);
        if (skills.some((x) => skillNameKey(x.name) === skillNameKey(r.skill.name))) return problems.push(`skills[${i}].name: another skill in this pack has that name`);
        skills.push(r.skill);
      });
  }

  const frameworks: PackFramework[] = [];
  if (raw.frameworks !== undefined) {
    if (!Array.isArray(raw.frameworks) || raw.frameworks.length > PACK_LIMITS.frameworks)
      problems.push(`"frameworks": a list of up to ${PACK_LIMITS.frameworks}`);
    else
      raw.frameworks.forEach((f, i) => {
        const at = `frameworks[${i}]`;
        if (!isObj(f)) return problems.push(`${at}: an object`);
        const fw = {
          name: str(f.name, 80), role: ROLES.includes(f.role as PackFrameworkRole) ? (f.role as PackFrameworkRole) : null,
          summary: str(f.summary, 600), whenToUse: str(f.whenToUse, 600),
          steps: Array.isArray(f.steps) && f.steps.length && f.steps.length <= PACK_LIMITS.steps ? f.steps.map((s) => str(s, 400)) : null,
          pairsWith: opt(f.pairsWith, 300), example: opt(f.example, 1200),
        };
        if (!fw.name) problems.push(`${at}.name: required, up to 80 characters`);
        if (!fw.role) problems.push(`${at}.role: one of ${ROLES.join(", ")}`);
        if (!fw.summary) problems.push(`${at}.summary: required`);
        if (!fw.whenToUse) problems.push(`${at}.whenToUse: required`);
        if (!fw.steps || fw.steps.some((s) => !s)) problems.push(`${at}.steps: 1–${PACK_LIMITS.steps} non-empty steps`);
        if (fw.pairsWith === null || fw.example === null) problems.push(`${at}: pairsWith/example too long`);
        for (const t of [fw.name, fw.summary, fw.whenToUse, fw.pairsWith, fw.example, ...(fw.steps ?? [])]) {
          if (!t) continue;
          if (LINK.test(t)) { problems.push(`${at}: has a link or web address`); break; }
          if (TAKEOVER.some((re) => re.test(t))) { problems.push(`${at}: tries to change the AI's own instructions or asks for secrets`); break; }
        }
        if (fw.name && fw.role && fw.summary && fw.whenToUse && fw.steps?.every(Boolean))
          frameworks.push({
            name: fw.name, role: fw.role, summary: fw.summary, whenToUse: fw.whenToUse, steps: fw.steps as string[],
            ...(fw.pairsWith ? { pairsWith: fw.pairsWith } : {}), ...(fw.example ? { example: fw.example } : {}),
          });
      });
  }

  const captionStyles: PackCaptionStyle[] = [];
  if (raw.captionStyles !== undefined) {
    if (!Array.isArray(raw.captionStyles) || raw.captionStyles.length > PACK_LIMITS.captionStyles)
      problems.push(`"captionStyles": a list of up to ${PACK_LIMITS.captionStyles}`);
    else
      raw.captionStyles.forEach((s, i) => {
        const name = isObj(s) ? str(s.name, 40) : null;
        const kind = isObj(s) && (s.kind === "caption" || s.kind === "text") ? s.kind : null;
        if (!name || !kind || !isObj(s) || !isObj(s.style)) return problems.push(`captionStyles[${i}]: name (≤40), kind caption|text and a style object`);
        if (!plainStyle(s.style)) return problems.push(`captionStyles[${i}].style: up to 60 plain values (text of one line, numbers, on/off)`);
        captionStyles.push({ name, kind, style: s.style });
      });
  }

  // a Home layout: only tile ids this app has are kept, in Home's order (one made on a newer app may name a tile this one lacks)
  let home: PackHome | undefined;
  if (raw.home !== undefined) {
    const hidden = isObj(raw.home) ? raw.home.hidden : null;
    if (!Array.isArray(hidden) || hidden.length > 100 || !hidden.every((t) => typeof t === "string")) problems.push('"home": { hidden: a list of Home tiles }');
    else home = { hidden: HOME_TILES.filter((t) => hidden.includes(t)) };
  }

  const designSystems: PackDesignSystem[] = [];
  let level: PackLevel = 0;
  if (raw.designSystems !== undefined) {
    if (!Array.isArray(raw.designSystems) || raw.designSystems.length > PACK_LIMITS.designSystems)
      problems.push(`"designSystems": a list of up to ${PACK_LIMITS.designSystems}`);
    else
      raw.designSystems.forEach((d, i) => {
        const at = `designSystems[${i}]`;
        if (!isObj(d)) return problems.push(`${at}: an object`);
        const sysName = typeof d.name === "string" && SYSTEM_NAME.test(d.name) && !["fonts", "sfx"].includes(d.name) ? d.name : null;
        const title = str(d.title, 60);
        const guide = typeof d.guide === "string" && d.guide.length <= PACK_LIMITS.guideChars ? d.guide : null;
        const kit = d.kit;
        const kitOk = kit === undefined || (typeof kit === "string" && kit.length <= PACK_LIMITS.kitChars) ||
          (isObj(kit) && typeof kit.shared === "string" && isObj(kit.kinds) && Object.values(kit.kinds).every((k) => typeof k === "string") &&
            JSON.stringify(kit).length <= PACK_LIMITS.kitChars);
        if (!sysName) problems.push(`${at}.name: lowercase letters, digits and dashes, 2–30 long`);
        if (!title) problems.push(`${at}.title: required`);
        if (!isObj(d.tokens)) problems.push(`${at}.tokens: an object`);
        if (guide === null) problems.push(`${at}.guide: text up to ${PACK_LIMITS.guideChars} characters`);
        if (!kitOk) problems.push(`${at}.kit: a script, or {shared, kinds}, up to ${PACK_LIMITS.kitChars} characters`);
        if (kit !== undefined && kitOk) level = 1;
        if (sysName && title && isObj(d.tokens) && guide !== null && kitOk)
          designSystems.push({ name: sysName, title, tokens: d.tokens, guide, ...(kit !== undefined ? { kit: kit as PackDesignSystem["kit"] } : {}) });
      });
  }

  // editor items: each list is checked on its own, then the editor defaults must name items this pack carries
  const grades = eachItem(raw, "grades", problems, (g, at) => {
    const name = itemName(g.name), title = str(g.title, 60);
    const cdl = isObj(g.cdl) ? g.cdl : null;
    const slope = triple(cdl?.slope, 0, 4), offset = triple(cdl?.offset, -1, 1), power = triple(cdl?.power, 0.1, 4);
    const saturation = inRange(cdl?.saturation, 0, 4);
    if (!name) problems.push(`${at}.name: lowercase letters, digits and dashes, 2–30 long`);
    if (!title) problems.push(`${at}.title: required, up to 60 characters`);
    if (!slope || !offset || !power || saturation === null)
      problems.push(`${at}.cdl: slope 0–4, offset −1 to 1, power 0.1–4 (three numbers each) and saturation 0–4`);
    return name && title && slope && offset && power && saturation !== null
      ? { name, title, cdl: { slope, offset, power, saturation } } : null;
  });

  const voiceMixes = eachItem(raw, "voiceMixes", problems, (v, at) => {
    const name = itemName(v.name), title = str(v.title, 60);
    const voiceLufs = inRange(v.voiceLufs, -40, -10);
    const bedLufs = v.bedLufs === undefined ? undefined : inRange(v.bedLufs, -60, -10);
    const enhancer = VOICE_ENHANCERS.find((e) => e === v.enhancer) ?? null;
    if (!name) problems.push(`${at}.name: lowercase letters, digits and dashes, 2–30 long`);
    if (!title) problems.push(`${at}.title: required, up to 60 characters`);
    if (voiceLufs === null) problems.push(`${at}.voiceLufs: a number from −40 to −10`);
    if (bedLufs === null) problems.push(`${at}.bedLufs: a number from −60 to −10, or leave it out for no bed`);
    if (!enhancer) problems.push(`${at}.enhancer: one of ${VOICE_ENHANCERS.join(", ")}`);
    return name && title && voiceLufs !== null && bedLufs !== null && enhancer
      ? { name, title, voiceLufs, ...(bedLufs !== undefined ? { bedLufs } : {}), enhancer } : null;
  });

  const sfxSets = eachItem(raw, "sfxSets", problems, (s, at) => {
    const name = itemName(s.name), title = str(s.title, 60);
    const license = str(s.license, 60);
    const source = opt(s.source, 200);
    const sounds: PackSfxSet["sounds"] = [];
    if (!Array.isArray(s.sounds) || !s.sounds.length || s.sounds.length > PACK_LIMITS.sounds)
      problems.push(`${at}.sounds: 1–${PACK_LIMITS.sounds} sounds`);
    else
      s.sounds.forEach((x, j) => {
        const id = isObj(x) ? str(x.id, 60) : null, category = isObj(x) ? str(x.category, 30) : null;
        const soundTitle = isObj(x) ? str(x.title, 80) : null;
        if (!id || !category || !soundTitle) problems.push(`${at}.sounds[${j}]: id, category and title`);
        else sounds.push({ id, category, title: soundTitle });
      });
    if (!name) problems.push(`${at}.name: lowercase letters, digits and dashes, 2–30 long`);
    if (!title) problems.push(`${at}.title: required, up to 60 characters`);
    if (!license) problems.push(`${at}.license: required (the licence every sound in the set is under)`);
    if (source === null || (source && !/^https:\/\//.test(source))) problems.push(`${at}.source: an https:// address`);
    return name && title && license && sounds.length && source !== null
      ? { name, title, license, ...(source ? { source } : {}), sounds } : null;
  });

  const resolve = eachItem(raw, "resolve", problems, (r, at) => {
    const name = itemName(r.name), title = str(r.title, 60);
    const minVersion = typeof r.minVersion === "string" && /^\d{1,3}\.\d{1,2}$/.test(r.minVersion) ? r.minVersion : null;
    const platform = r.platform === "macos" ? "macos" as const : null;
    if (!name) problems.push(`${at}.name: lowercase letters, digits and dashes, 2–30 long`);
    if (!title) problems.push(`${at}.title: required, up to 60 characters`);
    if (!minVersion) problems.push(`${at}.minVersion: "major.minor", like 19.1`);
    if (!platform) problems.push(`${at}.platform: "macos"`);
    return name && title && minVersion && platform ? { name, title, minVersion, platform } : null;
  });

  let editorDefaults: PackEditorDefaults | undefined;
  if (raw.editorDefaults !== undefined) {
    const d = isObj(raw.editorDefaults) ? raw.editorDefaults : null;
    const slots: Record<keyof PackEditorDefaults, string[]> = {
      designSystem: designSystems.map((x) => x.name), grade: grades.map((x) => x.name),
      voiceMix: voiceMixes.map((x) => x.name), sfxSet: sfxSets.map((x) => x.name),
    };
    if (!d) problems.push(`"editorDefaults": an object of slot → item name`);
    else {
      const out: PackEditorDefaults = {};
      for (const [slot, value] of Object.entries(d)) {
        if (!Object.hasOwn(slots, slot)) { problems.push(`editorDefaults: unknown slot "${slot}" (known: ${Object.keys(slots).join(", ")})`); continue; }
        const key = slot as keyof PackEditorDefaults;
        if (typeof value !== "string" || !slots[key].includes(value)) { problems.push(`editorDefaults.${slot}: no item named "${String(value)}" in this pack`); continue; }
        out[key] = value;
      }
      editorDefaults = Object.keys(out).length ? out : undefined;
    }
  }

  // permissions: what the items need is worked out from them; a declared list must cover it
  const implied: PackPermission[] = [];
  if (grades.length) implied.push("grade");
  if (voiceMixes.length) implied.push("voice");
  if (sfxSets.length) implied.push("sfx");
  if (resolve.length) implied.push("resolve");
  if (designSystems.some((d) => d.kit !== undefined)) implied.push("motion-kit");
  let permissions = implied;
  if (raw.permissions !== undefined) {
    const declared = Array.isArray(raw.permissions) && raw.permissions.every((p) => (PACK_PERMISSIONS as readonly unknown[]).includes(p))
      ? [...new Set(raw.permissions as PackPermission[])] : null;
    if (!declared) problems.push(`"permissions": a list of ${PACK_PERMISSIONS.join(", ")}`);
    else {
      for (const p of implied) if (!declared.includes(p)) problems.push(`"permissions": the items need "${p}", declare it`);
      permissions = declared;
    }
  }

  if (!Object.keys(instructions).length && !skills.length && !frameworks.length && !captionStyles.length && !designSystems.length && !home
    && !grades.length && !voiceMixes.length && !sfxSets.length && !resolve.length)
    problems.push("Empty: a pack needs instructions, frameworks, caption styles, a Home layout, design systems or editor items");

  if (problems.length) return { ok: false, problems };
  const pack: Pack = {
    format: 1, id: id!, name: name!, version: version!, author: author!, license: license!, description: description!,
    ...(niche ? { niche } : {}), ...(homepage ? { homepage } : {}),
    ...(permissions.length ? { permissions } : {}),
    ...(Object.keys(instructions).length ? { instructions } : {}),
    ...(skills.length ? { skills } : {}),
    ...(frameworks.length ? { frameworks } : {}),
    ...(captionStyles.length ? { captionStyles } : {}),
    ...(home ? { home } : {}),
    ...(designSystems.length ? { designSystems } : {}),
    ...(grades.length ? { grades } : {}),
    ...(voiceMixes.length ? { voiceMixes } : {}),
    ...(sfxSets.length ? { sfxSets } : {}),
    ...(resolve.length ? { resolve } : {}),
    ...(editorDefaults ? { editorDefaults } : {}),
  };
  return { ok: true, pack, level, problems: [] };
}

/** -1, 0, 1 for two x.y.z versions. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) < (pb[i] ?? 0) ? -1 : 1;
  return 0;
}
