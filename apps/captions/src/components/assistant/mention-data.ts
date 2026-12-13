import { useCallback, useEffect, useRef, useState } from "react";
import {
  BookOpen,
  Clapperboard,
  FileText,
  Film,
  Folder,
  FolderCog,
  NotebookPen,
  Palette,
  SlidersHorizontal,
  Terminal,
  type LucideIcon,
} from "lucide-react";
import type { AssistantRef, AssistantRefKind } from "@contracts/assistant";
import type { AnimationStylesView, EditingStylesView } from "@contracts/editor-styles";
import type { AssetCard, Collection } from "@contracts/library";
import { placeOf, type Skill } from "@contracts/skills";
import { videoSkills } from "@contracts/video-skills";
import { canUse, useMe } from "@/lib/auth";
import { refKey, type DraggedClip } from "@/lib/chat-clips";
import { listEdits } from "@/lib/editor";
import { listAssets, listCollections, listLibraries, searchLibrary } from "@/lib/library";
import { assetTitle, type ReviewAsset } from "@/lib/review";
import { listSkills } from "@/lib/skills";
import { docKindLabel, docTabLabel, type SessionRow, type WorkshopDocument } from "@/lib/workshop";

export type MentionMode = "ref" | "skill";

export interface MentionTrigger {
  mode: MentionMode;
  /** Index of `@` or `/` in the composer text. */
  start: number;
  /** Caret position at the end of the active query. */
  end: number;
  /** Text typed after `@` or `/` (not including the trigger char). */
  query: string;
}

const MAX_QUERY_LEN = 36;
const MAX_QUERY_SPACES = 2;
const BOUNDARY_BEFORE = /[\s([{"'«]/;

/**
 * Finds an active `@` or `/` trigger ending at `caret`, or null when the caret is in normal text,
 * an email (`a@b.com`), a URL (`https://a/b`), or after a leading space (`@ `).
 */
export function parseTrigger(text: string, caret: number): MentionTrigger | null {
  const end = Math.max(0, Math.min(caret, text.length));
  if (end === 0) return null;
  let spaces = 0;
  for (let i = end - 1; i >= 0; i--) {
    const ch = text[i]!;
    if (ch === "\n" || ch === "\r") return null;
    if (end - i > MAX_QUERY_LEN + 1) return null;
    if (ch === "@" || ch === "/") {
      const prev = i === 0 ? "" : text[i - 1]!;
      if (i > 0 && !BOUNDARY_BEFORE.test(prev)) return null;
      const query = text.slice(i + 1, end);
      if (/^\s/.test(query)) return null;
      return { mode: ch === "@" ? "ref" : "skill", start: i, end, query };
    }
    if (ch === " " || ch === "\t") {
      spaces++;
      if (spaces > MAX_QUERY_SPACES) return null;
    }
  }
  return null;
}

/** Removes the active `@query` or `/query` token from `text`, keeping spacing natural around the caret. */
export function stripTrigger(text: string, trigger: MentionTrigger): { text: string; caret: number } {
  const before = text.slice(0, trigger.start);
  let after = text.slice(trigger.end);
  if (before.endsWith(" ") && after.startsWith(" ")) after = after.slice(1);
  else if (!before && after.startsWith(" ")) after = after.slice(1);
  return { text: before + after, caret: before.length };
}

export function refIcon(ref: Pick<AssistantRef, "kind" | "detail">): LucideIcon {
  switch (ref.kind) {
    case "libraryFolder":
      return ref.detail === "Smart folder" ? FolderCog : Folder;
    case "workshop":
      return NotebookPen;
    case "workshopPiece":
      return FileText;
    case "editingStyle":
      return SlidersHorizontal;
    case "animationStyle":
    case "carouselStyle":
      return Palette;
    case "edit":
      return Clapperboard;
    case "review":
      return Film;
    case "knowledge":
      return BookOpen;
    case "skill":
      return Terminal;
  }
}

const KIND_FALLBACK: Record<AssistantRefKind, string> = {
  libraryFolder: "Media Library",
  workshop: "Project",
  workshopPiece: "Piece",
  editingStyle: "Editing style",
  animationStyle: "Animation style",
  carouselStyle: "Carousel style",
  edit: "Edit",
  review: "Review",
  knowledge: "Knowledge",
  skill: "Skill",
};

export const refSubtitle = (ref: Pick<AssistantRef, "kind" | "detail">): string => ref.detail || KIND_FALLBACK[ref.kind];

export type MentionCategoryId = "library" | "projects" | "editingStyles" | "visualStyles" | "editsReview" | "knowledge";

export interface MentionCategoryMeta {
  id: MentionCategoryId;
  label: string;
  shortLabel: string;
  icon: LucideIcon;
}

export const MENTION_CATEGORIES: readonly MentionCategoryMeta[] = [
  { id: "library", label: "Media Library", shortLabel: "Library", icon: Folder },
  { id: "projects", label: "Projects", shortLabel: "Project", icon: NotebookPen },
  { id: "editingStyles", label: "Editing styles", shortLabel: "Editing", icon: SlidersHorizontal },
  { id: "visualStyles", label: "Visual styles", shortLabel: "Visual", icon: Palette },
  { id: "editsReview", label: "Edits & Review", shortLabel: "Edit", icon: Clapperboard },
  { id: "knowledge", label: "Knowledge", shortLabel: "Knowledge", icon: BookOpen },
];

export type MentionDrill =
  | { kind: "libraryFolder"; libraryId: string; folderId: string; title: string; ref: AssistantRef }
  | { kind: "workshop"; sessionId: string; title: string; ref: AssistantRef };

export type MentionChoice =
  | {
      key: string;
      kind: "ref";
      ref: AssistantRef;
      category: MentionCategoryId;
      title: string;
      subtitle?: string;
      count?: number;
      parentId?: string | null;
      drill?: MentionDrill;
    }
  | {
      key: string;
      kind: "clip";
      clip: DraggedClip;
      category: "library";
      title: string;
      subtitle?: string;
    };

export interface SkillChoice {
  key: string;
  ref: AssistantRef;
  name: string;
  when: string;
}

export interface MentionCatalog {
  items: Record<MentionCategoryId, MentionChoice[]>;
  libraryIds: string[];
  /** Nested folders keyed by `${libraryId}:${parentFolderId}` for drill-in. */
  subfolders: Record<string, MentionChoice[]>;
}

const EMPTY_ITEMS = (): Record<MentionCategoryId, MentionChoice[]> => ({
  library: [],
  projects: [],
  editingStyles: [],
  visualStyles: [],
  editsReview: [],
  knowledge: [],
});

interface CategorySlice {
  items: MentionChoice[];
  libraryIds?: string[];
  subfolders?: Record<string, MentionChoice[]>;
}

const CACHE_TTL_MS = 90_000;
const CACHE_MAX = 60;

function makeCache<T>(ttl = CACHE_TTL_MS, max = CACHE_MAX) {
  const map = new Map<string, { at: number; data: T }>();
  return {
    get(key: string): T | undefined {
      const hit = map.get(key);
      if (!hit) return undefined;
      if (Date.now() - hit.at >= ttl) {
        map.delete(key);
        return undefined;
      }
      return hit.data;
    },
    set(key: string, data: T): void {
      if (map.has(key)) map.delete(key);
      map.set(key, { at: Date.now(), data });
      while (map.size > max) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
    },
    clear(): void {
      map.clear();
    },
  };
}

const catCache = makeCache<CategorySlice>();
const skillCache = makeCache<SkillChoice[]>();
const drillCache = makeCache<MentionChoice[]>();
const inFlight = new Map<string, Promise<CategorySlice>>();

/** Clears cached mention lists (used in tests). */
export function clearMentionCache(): void {
  catCache.clear();
  skillCache.clear();
  drillCache.clear();
  inFlight.clear();
}

const wsHeaders = (workspaceId?: string | null): HeadersInit | undefined =>
  workspaceId ? { "X-CT-Workspace": workspaceId } : undefined;

async function fetchJson<T>(url: string, workspaceId?: string | null): Promise<T | null> {
  try {
    const r = await fetch(url, { credentials: "same-origin", headers: wsHeaders(workspaceId) });
    if (!r.ok) return null;
    return (await r.json()) as T;
  } catch {
    return null;
  }
}

function assetToChoice(a: AssetCard, subtitle?: string): MentionChoice | null {
  if (!a.versionId) return null;
  const clip: DraggedClip = {
    id: a.id,
    versionId: a.versionId,
    title: a.title || "Clip",
    ...(a.thumbUrl ? { thumbUrl: a.thumbUrl } : {}),
  };
  return {
    key: `clip:${a.versionId}`,
    kind: "clip",
    clip,
    category: "library",
    title: clip.title,
    subtitle: subtitle ?? (a.roll === "a" ? "A-roll" : a.roll === "b" ? "B-roll" : a.kind === "image" ? "Photo" : a.kind === "audio" ? "Audio" : "Clip"),
  };
}

function folderChoice(libraryId: string, c: Collection, parentName?: string): MentionChoice {
  const smart = c.kind === "smart" || !!c.rule;
  const ref: AssistantRef = {
    kind: "libraryFolder",
    id: c.id,
    subId: libraryId,
    title: c.name,
    detail: smart ? "Smart folder" : "Media Library",
  };
  return {
    key: refKey(ref),
    kind: "ref",
    ref,
    category: "library",
    title: c.name,
    subtitle: parentName ? `In ${parentName}` : smart ? "Smart folder" : undefined,
    count: c.count,
    parentId: c.parentId,
    drill: { kind: "libraryFolder", libraryId, folderId: c.id, title: c.name, ref },
  };
}

type MentionPerms = { media: boolean; workshop: boolean; editor: boolean; design: boolean; review: boolean };

function categoryAllowed(cat: MentionCategoryId, perms: MentionPerms): boolean {
  switch (cat) {
    case "library":
      return perms.media;
    case "projects":
    case "knowledge":
      return perms.workshop;
    case "editingStyles":
      return perms.editor;
    case "visualStyles":
      return perms.editor || perms.design;
    case "editsReview":
      return perms.editor || perms.review;
  }
}

async function fetchCategory(cat: MentionCategoryId, workspaceId: string | null | undefined, perms: MentionPerms): Promise<CategorySlice> {
  switch (cat) {
    case "library": {
      if (!perms.media) return { items: [], libraryIds: [], subfolders: {} };
      const libs = await listLibraries(workspaceId ?? undefined).catch(() => []);
      const perLib = await Promise.all(
        libs.map(async (lib) => ({
          lib,
          collections: await listCollections(lib.id).catch(() => [] as Collection[]),
        })),
      );
      const top: MentionChoice[] = [];
      const nested: MentionChoice[] = [];
      const subfolders: Record<string, MentionChoice[]> = {};
      const libraryIds: string[] = [];
      for (const { lib, collections } of perLib) {
        libraryIds.push(lib.id);
        const byId = new Map(collections.map((c) => [c.id, c]));
        for (const c of collections) {
          const parent = c.parentId ? byId.get(c.parentId) : undefined;
          const choice = folderChoice(lib.id, c, parent?.name);
          if (c.parentId) {
            nested.push(choice);
            const k = `${lib.id}:${c.parentId}`;
            (subfolders[k] ??= []).push(choice);
          } else {
            top.push(choice);
          }
        }
      }
      return { items: [...top, ...nested], libraryIds, subfolders };
    }
    case "projects": {
      if (!perms.workshop) return { items: [] };
      const qs = workspaceId ? `?projectId=${encodeURIComponent(workspaceId)}` : "";
      const rows = await fetchJson<SessionRow[]>(`/api/workshop/sessions${qs}`, workspaceId);
      if (!Array.isArray(rows)) return { items: [] };
      return {
        items: rows.slice(0, 60).map((s) => {
          const title = s.title || "Untitled project";
          const ref: AssistantRef = { kind: "workshop", id: s.id, title, detail: "Project" };
          return {
            key: refKey(ref),
            kind: "ref",
            ref,
            category: "projects",
            title,
            drill: { kind: "workshop", sessionId: s.id, title, ref },
          };
        }),
      };
    }
    case "knowledge": {
      if (!perms.workshop) return { items: [] };
      const files = await fetchJson<Array<{ id: string; title?: string; name?: string }>>("/api/workshop/context-files", workspaceId);
      if (!Array.isArray(files)) return { items: [] };
      return {
        items: files.slice(0, 60).map((f) => {
          const title = f.title || f.name || "File";
          const ref: AssistantRef = { kind: "knowledge", id: f.id, title, detail: "Knowledge" };
          return { key: refKey(ref), kind: "ref", ref, category: "knowledge", title };
        }),
      };
    }
    case "editingStyles": {
      if (!perms.editor) return { items: [] };
      const view = await fetchJson<EditingStylesView>("/api/editor/styles", workspaceId);
      return {
        items: (view?.styles ?? []).map((s) => {
          const ref: AssistantRef = { kind: "editingStyle", id: s.id, title: s.name, detail: "Editing style" };
          return { key: refKey(ref), kind: "ref", ref, category: "editingStyles", title: s.name };
        }),
      };
    }
    case "visualStyles": {
      const [anim, carousel] = await Promise.all([
        perms.editor ? fetchJson<AnimationStylesView>("/api/editor/animation-styles", workspaceId) : Promise.resolve(null),
        perms.design ? fetchJson<AnimationStylesView>("/api/designs/styles", workspaceId) : Promise.resolve(null),
      ]);
      const list: MentionChoice[] = [];
      for (const s of anim?.styles ?? []) {
        const ref: AssistantRef = { kind: "animationStyle", id: s.id, title: s.name, detail: "Animation style" };
        list.push({ key: refKey(ref), kind: "ref", ref, category: "visualStyles", title: s.name, subtitle: "Animation" });
      }
      for (const s of carousel?.styles ?? []) {
        const ref: AssistantRef = { kind: "carouselStyle", id: s.id, title: s.name, detail: "Carousel style" };
        list.push({ key: refKey(ref), kind: "ref", ref, category: "visualStyles", title: s.name, subtitle: "Carousel" });
      }
      return { items: list };
    }
    case "editsReview": {
      const [edits, reviews] = await Promise.all([
        perms.editor ? listEdits(workspaceId).catch(() => []) : Promise.resolve([]),
        perms.review ? fetchJson<ReviewAsset[]>("/api/review", workspaceId) : Promise.resolve(null),
      ]);
      const combined: Array<{ at: number; choice: MentionChoice }> = [];
      for (const e of edits.slice(0, 30)) {
        const ref: AssistantRef = { kind: "edit", id: e.id, title: e.name, detail: "Edit" };
        combined.push({
          at: e.updatedAt ?? e.createdAt ?? 0,
          choice: { key: refKey(ref), kind: "ref", ref, category: "editsReview", title: e.name, subtitle: "Edit" },
        });
      }
      for (const a of (reviews ?? []).slice(0, 30)) {
        const title = assetTitle(a.name);
        const ref: AssistantRef = { kind: "review", id: a.id, title, detail: "Review" };
        combined.push({
          at: a.createdAt ?? 0,
          choice: { key: refKey(ref), kind: "ref", ref, category: "editsReview", title, subtitle: "Review" },
        });
      }
      combined.sort((a, b) => b.at - a.at);
      return { items: combined.map((x) => x.choice) };
    }
  }
}

function readCachedCatalog(cacheKey: string): { catalog: MentionCatalog; loaded: Partial<Record<MentionCategoryId, true>> } {
  const items = EMPTY_ITEMS();
  let libraryIds: string[] = [];
  let subfolders: Record<string, MentionChoice[]> = {};
  const loaded: Partial<Record<MentionCategoryId, true>> = {};
  for (const cat of MENTION_CATEGORIES) {
    const hit = catCache.get(`${cacheKey}:${cat.id}`);
    if (!hit) continue;
    loaded[cat.id] = true;
    items[cat.id] = hit.items;
    if (cat.id === "library") {
      libraryIds = hit.libraryIds ?? [];
      subfolders = hit.subfolders ?? {};
    }
  }
  return { catalog: { items, libraryIds, subfolders }, loaded };
}

const builtInChoices: SkillChoice[] = videoSkills.map(({ id, name, when }) => ({
  key: refKey({ kind: "skill", id }),
  ref: { kind: "skill", id, title: name, detail: "Built-in video skill" },
  name,
  when: `Built-in · ${when}`,
}));

async function fetchSkillChoices(workspaceId: string | null | undefined): Promise<SkillChoice[]> {
  try {
    const { skills } = await listSkills();
    return skills
      .filter((s: Skill) => s.on && placeOf(s) === "assistant" && (!s.projectIds?.length || (!!workspaceId && s.projectIds.includes(workspaceId))))
      .map((s) => ({
        key: refKey({ kind: "skill", id: s.id }),
        ref: { kind: "skill" as const, id: s.id, title: s.name, detail: "Skill" },
        name: s.name,
        when: s.when,
      }));
  } catch {
    return [];
  }
}

export function useMentionCatalog(
  open: boolean,
  mode: MentionMode | null,
  workspaceId: string | null | undefined,
  activeCategory: MentionCategoryId,
  query: string,
) {
  const me = useMe();
  const perms: MentionPerms = {
    media: canUse(me, "media"),
    workshop: canUse(me, "workshop"),
    editor: canUse(me, "editor"),
    design: canUse(me, "design"),
    review: canUse(me, "review"),
  };
  const permsKey = `${Number(perms.media)}${Number(perms.workshop)}${Number(perms.editor)}${Number(perms.design)}${Number(perms.review)}`;
  const cacheKey = `${me?.username ?? ""}:${workspaceId ?? ""}:${permsKey}`;
  const allowedCategories = MENTION_CATEGORIES.filter((c) => categoryAllowed(c.id, perms));

  const [state, setState] = useState(() => readCachedCatalog(cacheKey));
  const [skills, setSkills] = useState<SkillChoice[]>(() => skillCache.get(cacheKey) ?? []);
  const [loading, setLoading] = useState(false);

  // Drill-in items for the currently open folder or project
  const [drillItems, setDrillItems] = useState<Record<string, MentionChoice[]>>({});
  const [drillLoading, setDrillLoading] = useState<string | null>(null);

  // Live Media Library clip search while typing `@query`
  const [clipHits, setClipHits] = useState<MentionChoice[]>([]);
  const [searchingClips, setSearchingClips] = useState(false);

  const wantSearch = query.trim().length > 0;

  useEffect(() => {
    if (!open || mode !== "ref") return;
    const snap = readCachedCatalog(cacheKey);
    setState(snap);

    // Browse mode loads only the active category on demand; typing a query loads the rest for cross-category search
    const targets = wantSearch
      ? allowedCategories.map((c) => c.id)
      : categoryAllowed(activeCategory, perms)
        ? [activeCategory]
        : allowedCategories[0]
          ? [allowedCategories[0].id]
          : [];
    const missing = targets.filter((id) => !snap.loaded[id]);
    if (!missing.length) {
      setLoading(false);
      return;
    }

    let alive = true;
    setLoading(true);
    void Promise.all(
      missing.map((id) => {
        const key = `${cacheKey}:${id}`;
        let p = inFlight.get(key);
        if (!p) {
          p = fetchCategory(id, workspaceId, perms)
            .then((slice) => {
              catCache.set(key, slice);
              return slice;
            })
            .finally(() => {
              inFlight.delete(key);
            });
          inFlight.set(key, p);
        }
        return p.then((slice) => {
          if (!alive) return;
          setState((prev) => ({
            loaded: { ...prev.loaded, [id]: true },
            catalog: {
              items: { ...prev.catalog.items, [id]: slice.items },
              libraryIds: id === "library" ? (slice.libraryIds ?? []) : prev.catalog.libraryIds,
              subfolders: id === "library" ? (slice.subfolders ?? {}) : prev.catalog.subfolders,
            },
          }));
        });
      }),
    ).finally(() => {
      if (alive) setLoading(false);
    });
    return () => {
      alive = false;
    };
    // permsKey captures all permission booleans
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, mode, cacheKey, workspaceId, activeCategory, wantSearch]);

  useEffect(() => {
    if (!open || mode !== "skill") return;
    const hit = skillCache.get(cacheKey);
    if (hit) {
      setSkills(hit);
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    void fetchSkillChoices(workspaceId).then((data) => {
      skillCache.set(cacheKey, data);
      if (!alive) return;
      setSkills(data);
      setLoading(false);
    });
    return () => {
      alive = false;
    };
  }, [open, mode, cacheKey, workspaceId]);

  // Debounced clip search when typing after `@`
  const libIdsRef = useRef(state.catalog.libraryIds);
  libIdsRef.current = state.catalog.libraryIds;
  useEffect(() => {
    const q = query.trim();
    if (!open || mode !== "ref" || q.length < 2 || !state.catalog.libraryIds.length) {
      setClipHits([]);
      setSearchingClips(false);
      return;
    }
    let alive = true;
    setSearchingClips(true);
    const timer = window.setTimeout(() => {
      void Promise.all(
        libIdsRef.current.map((libId) =>
          searchLibrary(libId, q)
            .then((res) => res.hits.map((h) => h.asset))
            .catch(() => [] as AssetCard[]),
        ),
      ).then((groups) => {
        if (!alive) return;
        const seen = new Set<string>();
        const out: MentionChoice[] = [];
        for (const a of groups.flat()) {
          if (!a.versionId || seen.has(a.versionId)) continue;
          seen.add(a.versionId);
          const ch = assetToChoice(a);
          if (ch) out.push(ch);
          if (out.length >= 8) break;
        }
        setClipHits(out);
        setSearchingClips(false);
      });
    }, 150);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [open, mode, query, state.catalog.libraryIds]);

  const loadDrill = useCallback(
    async (drill: MentionDrill) => {
      const id = drill.kind === "libraryFolder" ? `folder:${drill.libraryId}:${drill.folderId}` : `workshop:${drill.sessionId}`;
      const hit = drillCache.get(id);
      if (hit) {
        setDrillItems((m) => ({ ...m, [id]: hit }));
        return;
      }
      setDrillLoading(id);
      let loaded: MentionChoice[];
      if (drill.kind === "libraryFolder") {
        const page = await listAssets(drill.libraryId, { collectionId: drill.folderId, limit: 30 }).catch(() => null);
        loaded = (page?.items ?? []).flatMap((a) => {
          const ch = assetToChoice(a);
          return ch ? [ch] : [];
        });
      } else {
        const docs = await fetchJson<WorkshopDocument[]>(`/api/workshop/sessions/${encodeURIComponent(drill.sessionId)}/docs`, workspaceId);
        loaded = (Array.isArray(docs) ? docs : []).map((doc) => {
          const title = docTabLabel(doc);
          const ref: AssistantRef = {
            kind: "workshopPiece",
            id: drill.sessionId,
            subId: doc.id,
            title,
            detail: drill.title,
          };
          return {
            key: refKey(ref),
            kind: "ref",
            ref,
            category: "projects",
            title,
            subtitle: docKindLabel(doc.kind),
          };
        });
      }
      drillCache.set(id, loaded);
      setDrillItems((m) => ({ ...m, [id]: loaded }));
      setDrillLoading((cur) => (cur === id ? null : cur));
    },
    [workspaceId],
  );

  return {
    catalog: state.catalog,
    loadedCats: state.loaded,
    allowedCategories,
    skills: perms.editor && mode === "skill" ? [...skills, ...builtInChoices] : skills,
    loading,
    drillItems,
    drillLoading,
    loadDrill,
    clipHits,
    searchingClips,
  };
}
