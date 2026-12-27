import { shortTitle, POST_LIMIT, PUBLISH_LABEL, type PublishAccount, type Trial } from "@contracts/publish";
import type { BatchPlan, SocialVideo } from "@contracts/social";
import type { PreparedReview, ReviewData } from "@contracts/finals-review";

export type Destination = {
  account: string;
  handle: string;
  trial?: Trial;
  caption?: string;
  /** Zero means now. An empty schedule field must never turn into "now". */
  at: number | null;
};
export type Draft = {
  caption: string;
  note: string;
  destinations: Destination[];
  unchecked?: Destination[];
};
export type Decision = "ready" | "flag" | "later";
export type Entry = {
  id: string;
  cut: string;
  drafts: Record<string, Draft>;
  decision?: Decision;
  sent?: { account: string; id: string }[];
  /** Other submissions still being tracked while editing a failed post. */
  tracking?: Entry["sent"];
};
export type Review = { entries: Entry[]; current: string };
export type Row = {
  entry: Entry;
  video: SocialVideo;
  cuts: SocialVideo[];
  draft: Draft;
  problems: string[];
  warnings: string[];
  delivery?: string;
};

export const cutKey = (v: SocialVideo) => JSON.stringify([v.itemId, v.versionId]);
export const localTime = (at: number) => {
  const d = new Date(at);
  return new Date(at - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};
export const readTime = (value: string) => {
  const at = new Date(value).getTime();
  return Number.isFinite(at) && localTime(at) === value ? at : null;
};
export const blocked = (a: PublishAccount) => ["expired", "missing"].includes(a.publishingPermission ?? "");
export const asDestination = (a: PublishAccount): Destination => ({
  account: a.key,
  handle: a.handle,
  at: 0,
});
export function byPiece(videos: SocialVideo[]) {
  const groups = new Map<string, SocialVideo[]>();
  for (const video of videos) {
    const list = groups.get(video.pieceId) ?? [];
    list.push(video);
    groups.set(video.pieceId, list);
  }
  return groups;
}

function initial(video: SocialVideo, accounts: PublishAccount[], prepared?: PreparedReview["videos"][number]): Draft {
  const available = accounts.filter((a) => !blocked(a));
  const here = available.filter((a) => a.here);
  const only = here.length === 1 ? here[0] : available.length === 1 ? available[0] : undefined;
  const destinations: Destination[] =
    prepared?.destinations?.map((p) => ({
      account: p.account,
      handle: accounts.find((a) => a.key === p.account)?.handle ?? "",
      at: p.at ?? 0,
      trial: p.trial,
      caption: p.caption,
    })) ?? (only ? [asDestination(only)] : []);
  // An AI suggestion shared by every account belongs in the main editable field.
  const shared = destinations[0]?.caption;
  if (shared !== undefined && destinations.every((d) => d.caption === shared)) {
    return { caption: shared, note: prepared?.note ?? "", destinations: destinations.map((d) => ({ ...d, caption: undefined })) };
  }
  return { caption: video.caption, note: prepared?.note ?? "", destinations };
}

/** A decision belongs to exactly one item and file. A replacement needs a new review even when its title is unchanged. */
export function loadReview(home: ReviewData, ids: string[], saved?: Review, prepared?: PreparedReview) {
  const groups = byPiece(home.videos);
  const previous = new Map(saved?.entries.map((e) => [e.id, e]));
  const suggested = new Map(prepared?.videos.map((v) => [v.pieceId, v]));
  const entries: Entry[] = [];
  let unavailable = prepared?.unavailable ?? 0;
  let changed = 0;
  for (const id of prepared ? suggested.keys() : ids) {
    const cuts = groups.get(id);
    const pick = suggested.get(id);
    const selected = pick && cuts?.find((v) => v.itemId === pick.itemId && v.versionId === pick.versionId);
    if (!cuts?.length || (pick && !selected)) {
      unavailable++;
      continue;
    }
    const old = previous.get(id);
    const keep = old && cuts.some((v) => cutKey(v) === old.cut);
    if (old && !keep) changed++;
    const video = selected ?? cuts.find((v) => v.winner) ?? cuts[0];
    const drafts: Record<string, Draft> = {};
    for (const v of cuts) {
      const key = cutKey(v);
      drafts[key] = old?.drafts[key] ?? initial(v, home.accounts, v === selected ? pick : undefined);
    }
    if (old && !keep && !old.sent && !old.tracking) {
      drafts[cutKey(video)] = copySettings(drafts[cutKey(video)], draftOf(old).destinations);
    }
    entries.push({
      ...(keep ? old : {}),
      id,
      cut: keep ? old.cut : cutKey(video),
      drafts,
    });
  }
  const current = entries.find((e) => e.id === saved?.current) ?? entries.find((e) => !e.decision && !e.sent) ?? entries[0];
  return {
    review: { entries, current: current?.id ?? "" },
    unavailable,
    changed,
  };
}

export const draftOf = (e: Entry) => e.drafts[e.cut];

/** Retain the original order and drafts across temporary gaps in library access. Only active rows can enter a plan. */
export function savedReview(review: Review, previous?: Review): Review {
  if (!previous) return review;
  const active = new Map(review.entries.map((e) => [e.id, e]));
  const entries = previous.entries.map((old) => {
    const entry = active.get(old.id);
    if (!entry) return old;
    active.delete(old.id);
    return { ...entry, drafts: { ...old.drafts, ...entry.drafts } };
  });
  return { current: review.current, entries: [...entries, ...active.values()] };
}

/** Move account-specific text with its account, including while the account is unchecked. */
export function setDestinations(draft: Draft, destinations: Destination[]): Draft {
  const selected = new Set(destinations.map((d) => d.account));
  const unchecked = [...draft.destinations, ...(draft.unchecked ?? [])].filter((d) => !selected.has(d.account));
  return { ...draft, destinations, unchecked };
}

function copySettings(draft: Draft, from: Destination[], offset = 0): Draft {
  const remembered = [...draft.destinations, ...(draft.unchecked ?? [])];
  const settings = from.map(({ account, handle, trial, at }) => {
    const previous = remembered.find((d) => d.account === account && d.handle === handle);
    if (at && offset) {
      const date = new Date(at);
      date.setDate(date.getDate() + offset);
      at = Number.isFinite(date.getTime()) ? date.getTime() : null;
    }
    return { account, handle, trial, at, caption: previous?.caption };
  });
  return setDestinations(draft, settings);
}

export function chooseCut(entry: Entry, video: SocialVideo) {
  const cut = cutKey(video);
  const draft = copySettings(entry.drafts[cut], draftOf(entry).destinations);
  return withDraft({ ...entry, cut, decision: undefined }, draft);
}

export function withDraft(e: Entry, draft: Draft): Entry {
  return {
    ...e,
    decision: e.decision === "ready" ? undefined : e.decision,
    drafts: { ...e.drafts, [e.cut]: draft },
  };
}

export function retryFailed(entry: Entry, failed: Set<string>): Entry {
  const draft = draftOf(entry);
  const tracking = (entry.sent ?? entry.tracking ?? []).filter((p) => !failed.has(p.account));
  const selected = [...draft.destinations, ...(draft.unchecked ?? [])].filter((d) => failed.has(d.account));
  if (entry.tracking) selected.unshift(...draft.destinations);
  const retry = setDestinations(draft, selected);
  // Keep the approved caption if the shared description is edited during a retry.
  retry.unchecked = retry.unchecked?.map((d) =>
    tracking.some((p) => p.account === d.account) ? { ...d, caption: d.caption ?? draft.caption } : d,
  );
  return withDraft({ ...entry, sent: undefined, tracking: tracking.length ? tracking : undefined }, retry);
}

export function submitted(entry: Entry, accepted: NonNullable<Entry["sent"]>): Entry {
  const draft = draftOf(entry);
  const tracked = draft.unchecked?.filter((d) => entry.tracking?.some((p) => p.account === d.account)) ?? [];
  const combined = tracked.length ? withDraft(entry, setDestinations(draft, [...tracked, ...draft.destinations])) : entry;
  return { ...combined, decision: undefined, sent: [...(entry.tracking ?? []), ...accepted], tracking: undefined };
}

export function nextIn(entries: Entry[], current: string, includeDecided = false) {
  const at = entries.findIndex((e) => e.id === current);
  for (let i = 1; i <= entries.length; i++) {
    const next = entries[(at + i) % entries.length];
    if (next.id !== current && !next.sent && (includeDecided || !next.decision)) return next;
  }
}

/** Copy destinations and timing only. Each cut keeps its own captions and notes. */
export function spread(entries: Entry[], source: Entry, days: number) {
  const start = entries.indexOf(source);
  let offset = 0;
  const result = [...entries];
  for (let i = 1; i < entries.length; i++) {
    const index = (start + i) % entries.length;
    const entry = entries[index];
    if (entry.decision || entry.sent || entry.tracking) continue;
    offset += days;
    const drafts: Entry["drafts"] = {};
    for (const [key, draft] of Object.entries(entry.drafts)) {
      drafts[key] = copySettings(draft, draftOf(source).destinations, offset);
    }
    result[index] = { ...entry, drafts };
  }
  return result;
}

const pair = (key: string, other: string | number) => JSON.stringify([key, typeof other === "number" ? Math.floor(other / 60000) : other]);
export function reviewRows(entries: Entry[], home: ReviewData, now: number): Row[] {
  const groups = byPiece(home.videos);
  const accounts = new Map(home.accounts.map((a) => [a.key, a]));
  const attempts = new Map<string, string>();
  const outcomes = new Map(home.posts.map((p) => [p.id, p]));
  const times = new Set(home.slots?.map((s) => pair(s.account, s.at)));
  for (const p of home.posts) {
    if (p.state === "cancelled" || p.state === "failed") continue;
    const message = {
      scheduled: "already scheduled",
      running: "publishing",
      done: "already published",
      unconfirmed: "check the previous attempt",
    }[p.state];
    attempts.set(pair(p.account, p.versionId || p.itemId), message);
    if (p.state === "scheduled") times.add(pair(p.account, p.at));
  }
  const reserved = new Map<string, string>();
  for (const e of entries) {
    if (e.decision !== "ready" || e.sent) continue;
    const file = groups.get(e.id)!.find((v) => cutKey(v) === e.cut)!.versionId;
    for (const d of draftOf(e).destinations) {
      reserved.set(pair(d.account, file), e.id);
      if (d.at) reserved.set(pair(d.account, d.at), e.id);
    }
  }
  const rows: Row[] = [];
  for (const entry of entries) {
    const cuts = groups.get(entry.id)!;
    const video = cuts.find((v) => cutKey(v) === entry.cut)!;
    const draft = draftOf(entry);
    const taken = (key: string) => reserved.has(key) && reserved.get(key) !== entry.id;
    const problems: string[] = [];
    const warnings: string[] = [];
    let delivery: string | undefined;
    const submitted = entry.sent ?? entry.tracking;
    if (submitted) {
      const states = submitted.map((p) => outcomes.get(p.id)?.state);
      if (states.includes("failed")) warnings.push("Review failed posts");
      if (states.includes("unconfirmed")) warnings.push("Check the account");
      if (states.includes("cancelled")) warnings.push("Schedule cancelled");
      if (states.includes("running")) delivery = "Publishing";
      else if (states.every((s) => s === "done")) delivery = "Published";
      else if (states.every((s) => s === "scheduled")) delivery = "Scheduled";
      else if (warnings.length) delivery = "Needs attention";
    }
    if (!entry.sent) {
      if (!draft.destinations.length) problems.push("Choose an account");
      for (const d of draft.destinations) {
        const a = accounts.get(d.account);
        const label =
          (a ? PUBLISH_LABEL[a.platform] + " · " : "") + "@" + (d.handle || a?.handle || "disconnected");
        if (!a || blocked(a) || a.handle !== d.handle) problems.push(label + " needs reconnecting or reselecting");
        const caption = d.caption ?? draft.caption;
        if (caption.length > POST_LIMIT) problems.push(label + " description is too long");
        if (!caption.trim()) warnings.push("No post description");
        const v = pair(d.account, video.versionId);
        const post = attempts.get(v) ?? attempts.get(pair(d.account, video.itemId));
        if (post) problems.push(label + " · " + post);
        else if (taken(v)) problems.push(label + " · same file already in plan");
        if (d.at === null || (d.at !== 0 && (!Number.isFinite(d.at) || d.at <= now))) problems.push(label + " · choose a future time");
        else if (d.at && (times.has(pair(d.account, d.at)) || taken(pair(d.account, d.at)))) problems.push(label + " · time already taken");
      }
    }
    rows.push({
      entry,
      video,
      cuts,
      draft,
      problems,
      delivery,
      warnings: [...new Set(warnings)],
    });
  }
  return rows;
}

export function plansFor(rows: Row[]): BatchPlan[] {
  return rows.flatMap(({ entry, video, draft }) =>
    entry.decision === "ready" && !entry.sent
      ? draft.destinations.map((d) => ({
          account: d.account,
          handle: d.handle,
          pieceId: entry.id,
          versionId: video.versionId,
          itemId: video.itemId,
          trial: d.trial,
          caption: d.caption ?? draft.caption,
          ...(d.account.startsWith("youtube:") && { reviewedTitle: shortTitle(d.caption ?? draft.caption, video.label) }),
          at: d.at ?? -1,
        }))
      : [],
  );
}

export const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
export const audience = (trial?: Trial) => (trial === "auto" ? "Automatic trial" : trial === "manual" ? "Manual trial" : "Public");

export type Filter = "all" | "issues" | "unchecked" | "flag" | "later" | "ready" | "sent";
export function matches(row: Row, filter: Filter) {
  switch (filter) {
    case "all":
      return true;
    case "sent":
      return !!row.entry.sent;
    case "issues":
      return !!(row.problems.length || row.warnings.length);
    case "unchecked":
      return !row.entry.decision && !row.entry.sent;
    default:
      return row.entry.decision === filter;
  }
}

export function status(row: Row) {
  if (row.entry.sent) return row.delivery ?? "Submitted";
  if (row.entry.decision === "flag") return "Flagged";
  if (row.entry.decision === "later") return "Later";
  if (row.entry.decision === "ready") return "Ready";
  return "Unchecked";
}
