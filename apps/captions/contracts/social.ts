import { PUBLISH_LABEL, type Publication, type PublishAccount, type Trial } from "./publish";

/** Listed in Settings so a read-only connection is distinguishable from a publishing destination. */
export const unavailableDestinations = ["TikTok", "Threads", "LinkedIn", "Pinterest", "X"] as const;
export const destinationName = (a: Pick<PublishAccount, "platform" | "handle">) =>
  PUBLISH_LABEL[a.platform] + " · @" + a.handle;

export interface SocialVideo {
  libraryId: string;
  pieceId: string;
  title: string;
  itemId: string;
  label: string;
  versionId: string;
  caption: string;
  winner: number;
}
export interface Plan {
  reviewedTitle?: string;
  itemId: string;
  versionId: string;
  account: string;
  caption: string;
  trial?: Trial;
  at: number;
  lateMinutes?: number;
  retry?: string;
}
/** An accepted cut and destination. A zero time publishes now, all other times are Unix milliseconds. */
export interface BatchPlan extends Plan {
  pieceId: string;
  handle: string;
}
/** Results correspond to submitted plans in order. IDs appear only after the whole batch was accepted. */
export interface BatchResult {
  results: Array<{ error?: string; id?: string }>;
}
export interface InstagramHistory {
  posts: CalendarPost[];
  warnings: string[];
}

export interface TrialStatus {
  released?: boolean;
  crossposted?: boolean;
}

export interface CalendarPost extends Omit<Publication, "state"> {
  /** Verified Publisher mobile session, or a manual label on imported Instagram posts. */
  mobile?: number | null;
  trialStatus?: TrialStatus;
  instagram?: { cover?: string; kind: "Trial" | "Likely trial" | "Released trial" | "Reel" | "Post" | "Carousel" };
  state: Publication["state"] | "scheduled" | "cancelled";
  title: string;
  label: string;
  versionId: string;
  caption: string;
  mediaId?: string;
  revision?: string;
  lateMinutes?: number;
  startedAt?: number;
  attemptAt?: number;
}
export interface RuleInput {
  account: string;
  keywords: string;
  message: string;
  post: string;
  enabled: boolean;
}
export interface ReplyRule extends Omit<RuleInput, "enabled"> {
  id: string;
  since: number | null;
  revision: string;
  checked: number | null;
  error: string | null;
  sent: number;
  failed: number;
  lastError: string | null;
  lastSent: number | null;
}
export interface SocialHome {
  moreHistory?: boolean;
  accounts: PublishAccount[];
  schedules?: import("./posting-times").PostingTimes[];
  videos: SocialVideo[];
  posts: CalendarPost[];
  rules: ReplyRule[];
}
export interface GridPost {
  caption?: string;
  kind?: "Reel" | "Carousel" | "Post";
  id: string;
  at: number;
  title: string;
  cover?: string;
  url: string;
  shared?: boolean;
}
export interface RecentPost {
  id: string;
  title: string;
  url?: string;
}
export interface Sample {
  text: string;
  source: "comment" | "message";
}
export interface Topic {
  question: string;
  comments: number;
  messages: number;
  idea: string;
}
export interface Audience {
  topics: Topic[];
  comments: number | null;
  messages: number | null;
  warnings: string[];
}
export interface TrialStats {
  released?: boolean;
  checkedAt?: number;
  id: string;
  views?: number;
  reach?: number;
  saved?: number;
  shares?: number;
  watchMs?: number;
  error?: string;
}
export interface AdResult {
  id: string;
  name: string;
  account: string;
  currency: string;
  spend: number;
  impressions: number;
  purchases: number;
  value?: number;
  video?: string;
  mediaId?: string;
}
export interface AdReport {
  rows: AdResult[];
  warnings: string[];
}

const words = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
export function matchesComment(keywords: string, comment: string): boolean {
  const line = " " + words(comment).join(" ") + " ";
  return keywords.split(",").some((k) => {
    const phrase = words(k).join(" ");
    return !!phrase && line.includes(" " + phrase + " ");
  });
}

/** Cluster similar questions locally. Keep the original wording for the creator to judge. */
export function questionIdeas(samples: Sample[]): Topic[] {
  const groups: { terms: Set<string>; topic: Topic }[] = [];
  const filler = new Set(
    "i am is a an are was the my me we it this that to of at for you your can could how what when where why which do does did would should please with in on and or".split(
      " ",
    ),
  );
  for (const { text, source } of samples) {
    const line = text
      .split(/(?<=[.!?？])\s+|\n/u)
      .map((x) => x.trim())
      .find((s) => /[?？]/u.test(s) || /^(how|why|when|can|could|do|what|where|which|should|is|are)\b/i.test(s));
    if (!line) continue;
    const terms = new Set(words(line).filter((w) => !filler.has(w)));
    if (!terms.size) continue;
    let match = groups.find((g) => {
      let common = 0;
      for (const t of terms) if (g.terms.has(t)) common++;
      return common >= Math.max(g.terms.size, terms.size) * 0.6;
    });
    if (!match) {
      const angle = /^how\b/i.test(line)
        ? "Show the steps"
        : /^(can|should|is|are)\b/i.test(line)
          ? "Explain when it works and when to skip it"
          : "Answer with a real example";
      match = { terms, topic: { question: line, comments: 0, messages: 0, idea: angle + " — “" + line + "”" } };
      groups.push(match);
    }
    if (source === "comment") match.topic.comments++;
    else match.topic.messages++;
  }
  return groups.map((g) => g.topic).sort((a, b) => b.comments + b.messages - a.comments - a.messages);
}

export interface TrialDecision {
  classification?: "trial" | "regular";
  match?: "shared" | "different";
}

export interface RankedTrial extends TrialDecision, TrialStatus {
  lifetime?: number;
  observedAt?: number;
  facebookViews?: number;
  captionMatch?: string;

  caption?: string;
  id: string;
  at: number;
  title: string;
  url?: string;
  cover?: string;
  views?: number;
  inferred?: boolean;
  facebook: "unmatched" | "review" | "shared";
  reason?: string;
  facebookUrl?: string;
}

export interface TrialRanking {
  syncedAt?: number;
  fullAt?: number;
  rows: RankedTrial[];
  warnings: string[];
}
