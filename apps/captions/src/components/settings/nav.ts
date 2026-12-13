import { BookOpenText, MessageSquare, AudioLines, Bookmark, Bot, CalendarClock, Clapperboard, Cpu, FolderOpen, HardDrive, KeyRound, LayoutGrid, Mic, Monitor, Palette, Puzzle, Server, Settings2, Share2, ShieldCheck, SlidersHorizontal, Tag, UserRound, Users } from "lucide-react";
import { PLUGINS_GROUP, settingsWithPlugins, toolSectionsFor, visibleSettings, type PluginSettingsSection, type SettingsEntry } from "@/lib/plugin";
import { webPlugins } from "@/plugins.gen";

type PluginList = ReadonlyArray<{ settings?: PluginSettingsSection[]; replaces?: { storage?: unknown } }>;

/**
 * The Settings pages: the one place that says which sections exist, which install and person sees each, and where old
 * ids go. The sidebar (SettingsPage), the account button and the search all read this.
 */

/** Every page id a Settings route can open. Adding one: add it here, to BUILTIN, and to PAGE_BODIES (pages.tsx). */
export const SETTINGS_PAGE_IDS = [
  "general", "assistant", "skills", "appearance", "tools", "folders", "storage", "library", "providers", "voice", "dictation", "devices", "automations", "memory", "connectors", "keys", "own-ai",
  "servers", "policies", "team", "admin", "account", "plugin", "workspace",
] as const;
export type SettingsPageId = (typeof SETTINGS_PAGE_IDS)[number];

/** What decides which sections show: the server (with a team or not), the person's role, and whether this is the Mac app. */
export interface NavContext {
  team: boolean;
  admin: boolean;
  mac: boolean;
}

interface BuiltinEntry extends SettingsEntry {
  id: SettingsPageId;
  /** Only on a server with a team (a Server or Cloud). */
  teamOnly?: boolean;
  /** Only in the Mac app, where this computer's own settings are (servers). */
  macOnly?: boolean;
  /** False: routable but not in the sidebar (account: the account button is its entry). */
  listed?: false;
}

/**
 * The built-in sections in sidebar order, grouped by whose setting it is: "You" (the person's, the same in every
 * workspace: their AI providers too), "Workspace" (what belongs to one workspace: each of these pages carries the
 * workspace selector, workspace-pick.tsx, and shows every workspace's things or the chosen one's), "Server" (what this
 * server does and keeps, and who is on it; an admin sees everyone's, a member their own). A page with no selector is the
 * same in every workspace. A tool's own settings are in the "Tool settings" block at the end (lib/plugin.ts
 * PLUGINS_GROUP): what is added to one tool on that tool's page (/settings/tools/<tile>), the Media Library's and Voice's
 * own pages, then a plug-in's own section with no group. No group of one page: a page joins the group it belongs to. There is no Admin page: its old
 * addresses go to Team, Storage, API keys and the plug-ins' own pages (AdminSection.tsx).
 */
const BUILTIN: ReadonlyArray<BuiltinEntry> = [
  { id: "general", title: "General", icon: SlidersHorizontal, group: "You" },
  { id: "appearance", title: "Appearance", icon: Palette, group: "You" },
  { id: "tools", title: "Tools", icon: LayoutGrid, group: "You" },
  { id: "dictation", title: "Dictation", icon: Mic, group: "You", macOnly: true },
  { id: "devices", title: "Computers", icon: Monitor, group: "You" },
  { id: "servers", title: "Servers", icon: Server, group: "You", macOnly: true },
  { id: "assistant", title: "Assistant", icon: MessageSquare, group: "You", macOnly: true },
  { id: "skills", title: "Skills", icon: BookOpenText, group: "You" },
  { id: "providers", title: "Providers", icon: Cpu, group: "You" },
  { id: "own-ai", title: "Headless access", icon: Bot, group: "You" },
  { id: "workspace", title: "Details", icon: Tag, group: "Workspace" },
  { id: "connectors", title: "Social accounts", icon: Share2, group: "Workspace" },
  { id: "folders", title: "Folders", icon: FolderOpen, group: "Workspace" },
  { id: "automations", title: "Scheduled tasks", icon: CalendarClock, group: "Workspace" },
  { id: "memory", title: "Memory", icon: Bookmark, group: "Workspace" },
  { id: "policies", title: "Video work", icon: Settings2, group: "Server", adminOnly: true },
  { id: "team", title: "Team", icon: Users, group: "Server", teamOnly: true },
  { id: "storage", title: "Storage", icon: HardDrive, group: "Server" },
  { id: "keys", title: "API keys", icon: KeyRound, group: "Server" },
  // tools, so with the tools' pages (withToolPages puts those first in this block). The Media Library's page shows the
  // chosen workspace's library and its sound effects
  { id: "library", title: "Media Library", icon: Clapperboard, group: PLUGINS_GROUP },
  { id: "voice", title: "Voice", icon: AudioLines, group: PLUGINS_GROUP },
  { id: "account", title: "Account", icon: UserRound, listed: false },
  { id: "admin", title: "Admin", icon: ShieldCheck, listed: false },
  // one installed plug-in's page (/settings/plugin/<id>): its workspaces and settings, opened from Community
  { id: "plugin", title: "Plug-in", icon: Puzzle, listed: false },
];

/** Old ids and where they go, as full paths. */
export const RETIRED_PATHS: Readonly<Record<string, string>> = {
  setup: "/settings/general",
  cache: "/settings/general",
  "this-mac": "/settings/devices",
  "my-keys": "/settings/keys",
  packs: "/community/installed",
  editor: "/settings/tools/editor",
  "sound-effects": "/settings/library#sfx",
  // a page of its own, not Settings (pages/UsagePage.tsx); the Plan row is on Providers
  usage: "/usage",
};

/** Every section this install and person may open (sidebar and account page), with the plug-ins' sections placed in. */
export function sectionsFor(ctx: NavContext, plugins: PluginList = webPlugins): SettingsEntry[] {
  // a plug-in that keeps the server's folders (`replaces.storage`) has only admins edit them: a member's Folders page
  // is this Mac's Folder access alone, so they have the page in the Mac app only
  const pluginFolders = plugins.some((p) => !!p.replaces?.storage);
  const allowed = BUILTIN.filter(
    (s) => (ctx.team || !s.teamOnly) && (ctx.mac || !s.macOnly) && (ctx.admin || !s.adminOnly) && (s.id !== "folders" || ctx.admin || !pluginFolders || ctx.mac),
  );
  // a plug-in's server-wide page (adminTab, was an Admin tab): admins on a server with a team only, as Admin was
  const shown = settingsWithPlugins(allowed, plugins).filter((s) => (ctx.team && ctx.admin) || !("adminTab" in s && s.adminTab));
  const entries = visibleSettings(shown, { role: ctx.admin ? "admin" : "user" });
  return ctx.mac ? entries.map((s) => s.id === "tools" ? { ...s, title: "Home tools" } : s) : entries;
}

/** The sections the sidebar lists: sectionsFor without the routable-only ones (account). */
export function navListFor(ctx: NavContext, plugins: PluginList = webPlugins): SettingsEntry[] {
  return sectionsFor(ctx, plugins).filter((s) => !("listed" in s && s.listed === false));
}

/**
 * The sidebar list with one entry per tool that has a settings page (`tools/<tile>`, so its link is that page), first in
 * the Tool settings block, before the plug-ins' own sections: a tool's settings open from the sidebar like every other
 * page, never from a row of the Tools list.
 */
export function withToolPages(list: ReadonlyArray<SettingsEntry>, tools: ReadonlyArray<Pick<SettingsEntry, "id" | "title" | "icon">>): SettingsEntry[] {
  const pages = tools.map((t) => ({ ...t, id: `tools/${t.id}`, group: PLUGINS_GROUP }));
  const at = list.findIndex((s) => s.group === PLUGINS_GROUP);
  return at < 0 ? [...list, ...pages] : [...list.slice(0, at), ...pages, ...list.slice(at)];
}

/** Consecutive sidebar sections by group: the heading each block shows ("undefined" = the top block, no heading). */
export function navBlocks(list: ReadonlyArray<SettingsEntry>): Array<{ heading?: string; items: SettingsEntry[] }> {
  const blocks: Array<{ heading?: string; items: SettingsEntry[] }> = [];
  for (const s of list) {
    const last = blocks[blocks.length - 1];
    if (last && last.heading === s.group) last.items.push(s);
    else blocks.push({ heading: s.group, items: [s] });
  }
  return blocks;
}

/** Where a Settings path goes: a page to draw, or a redirect (old ids, a page this install does not show). */
export type SectionResolution = { kind: "page"; id: string } | { kind: "redirect"; to: string };

export function resolveSection(section: string, ctx: NavContext, plugins: PluginList = webPlugins): SectionResolution {
  if (RETIRED_PATHS[section]) return { kind: "redirect", to: RETIRED_PATHS[section] };
  if (sectionsFor(ctx, plugins).some((s) => s.id === section)) return { kind: "page", id: section };
  // a plug-in section drawn on its tool's page
  const onTool = toolSectionsFor({ role: ctx.admin ? "admin" : "user" }, plugins as ReadonlyArray<{ settings?: PluginSettingsSection[] }>).find((s) => s.id === section);
  if (onTool) return { kind: "redirect", to: `/settings/tools/${onTool.tool}` };
  return { kind: "redirect", to: "/settings/general" };
}
