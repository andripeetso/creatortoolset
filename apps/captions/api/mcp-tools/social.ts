import { occupiedMinutes, slotsBetween } from "../../contracts/posting-times";
import { validTimezone } from "../../contracts/automations";
import { POST_LIMIT, shortTitle, TRIALS } from "../../contracts/publish";
import { destinationName, type Plan, type RuleInput, type SocialHome } from "../../contracts/social";
import { ToolError, type Args, type ToolModule } from "./types";

const path = "/api/library/social";
const str = { type: "string" };
const revision = { id: str, revision: str };
const plan = {
  type: "object",
  properties: {
    itemId: str,
    versionId: str,
    account: str,
    at: { type: "string", description: "ISO 8601 including UTC offset" },
    caption: str,
    lateMinutes: { type: "integer", minimum: 1, description: "Skip if later than this many minutes. Omit to allow late delivery." },
    retry: { ...str, description: "Unconfirmed attempt ID after checking the account." },
    trial: { type: "string", enum: [...TRIALS] },
  },
  required: ["itemId", "versionId", "account", "at", "caption"],
};

function futureTime(value: unknown) {
  // Date.parse rolls impossible dates into the following month. Check the calendar day before applying the offset.
  if (typeof value === "string" && /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/i.test(value)) {
    const day = value.slice(0, 10);
    const at = Date.parse(value);
    if (at > Date.now() && new Date(day).toISOString().slice(0, 10) === day) return at;
  }
  throw new ToolError("Give a future date and time with a time zone offset.");
}

function freeTimes(home: SocialHome, a: Args) {
  const schedule = home.schedules?.find((s) => s.account === a.openings_for);
  if (!schedule?.slots.length) throw new ToolError("Set weekly posting times for this account in Publisher first.");
  const from = a.starting === undefined ? Date.now() + 1 : futureTime(a.starting);
  const busy = occupiedMinutes(home.posts, schedule.account);
  return slotsBetween(schedule, from, from + 14 * 86400000).filter((at) => !busy.has(Math.floor(at / 60000)));
}

export const socialTools: ToolModule = {
  defs: [
    {
      name: "finals_calendar",
      description:
        "List the workspace’s Finals videos, connected publishing accounts, calendar and comment reply rules. Use the exact itemId, versionId, account key and revision in edits. Calendar timestamps are ISO UTC. Saved weekly posting times use the account time zone and Sunday is weekday 0.",
      inputSchema: {
        type: "object",
        properties: {
          openings_for: { ...str, description: "Account key to list two weeks of unoccupied posting times." },
          starting: { ...str, description: "Optional future ISO date and time with offset for openings." },
          piece: { ...str, description: "Only videos and posts for this Finals piece." },
          offset: { type: "integer", minimum: 0 },
          limit: { type: "integer", minimum: 1, description: "Page through video choices. Posts and rules are returned independently." },
        },
      },
    },
    {
      name: "finals_prepare_review",
      description:
        "Prepare a private batch to review in Finals and return its link. Use one cut per piece in review order and exact IDs and account keys from finals_calendar. No posts are approved, published or scheduled.",
      inputSchema: {
        type: "object",
        properties: {
          videos: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              properties: {
                pieceId: str,
                itemId: str,
                versionId: str,
                note: str,
                destinations: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      account: str,
                      caption: str,
                      trial: { ...plan.properties.trial, description: "Instagram only. Omit for a regular Reel." },
                      at: { ...plan.properties.at, description: "Future ISO 8601 time with UTC offset. Omit to suggest posting on confirmation." },
                    },
                    required: ["account"],
                  },
                },
              },
              required: ["pieceId", "itemId", "versionId"],
            },
          },
        },
        required: ["videos"],
      },
    },
    {
      name: "finals_schedule",
      description:
        "Schedule public Reels or YouTube Shorts with a caption and future time per account. Shorts must be square or vertical and up to three minutes long. The first caption line also becomes the YouTube title, up to 100 characters. Only Instagram supports trial. Edit a pending schedule with id, revision and one plan. To cancel supply cancel=true, id and revision. Never deletes a published post.",
      inputSchema: { type: "object", properties: { ...revision, cancel: { type: "boolean" }, plans: { type: "array", items: plan } } },
    },
    {
      name: "finals_reply_rule",
      description:
        "Create or edit a keyword rule. Comma-separated phrases, one private message per new matching comment. Empty post watches the latest 25 posts. Set enabled=false to save paused. For an edit or pause include the rule’s id and revision.",
      inputSchema: {
        type: "object",
        properties: { ...revision, account: str, keywords: str, message: str, post: str, enabled: { type: "boolean" } },
        required: ["account", "keywords", "message", "enabled"],
      },
    },
    {
      name: "finals_social_report",
      description:
        "Read recent posts for a reply rule, audience questions and ideas from comments and messages, Instagram trial metrics by media ID, Instagram insights (best times, repeats and reuse ideas), or 30 days of attributed ad purchases. Use an account key from finals_calendar.",
      inputSchema: {
        type: "object",
        properties: { account: str, report: { type: "string", enum: ["posts", "audience", "trials", "ads", "insights"] },
          timezone: { ...str, description: "IANA time zone for insights. Defaults to UTC." } },
        required: ["account", "report"],
      },
    },
  ],
  handlers: {
    finals_calendar: async (a, ctx) => {
      const home = await ctx.json<SocialHome>(path);
      const all = a.piece ? home.videos.filter((v) => v.pieceId === a.piece) : home.videos;
      const items = new Set(all.map((v) => v.itemId));
      const offset = Math.max(0, Math.trunc(Number(a.offset)) || 0);
      const end = offset + Math.max(1, Math.trunc(Number(a.limit)) || all.length);
      const iso = (time?: number) => (time ? new Date(time).toISOString() : undefined);
      return {
        ...home,
        videos: all.slice(offset, end),
        ...(end < all.length && { next_offset: end }),
        posts: home.posts
          .filter((p) => !a.piece || items.has(p.itemId))
          .map((p) => ({ ...p, at: iso(p.at), startedAt: iso(p.startedAt), attemptAt: iso(p.attemptAt), finishedAt: iso(p.finishedAt) })),
        ...(a.openings_for ? { openings: freeTimes(home, a).map(iso) } : {}),
        link: ctx.origin + "/scheduler/calendar",
      };
    },
    finals_prepare_review: async (a, ctx) => {
      if (!Array.isArray(a.videos) || !a.videos.length) throw new ToolError("Choose videos from finals_calendar.");
      const videos = a.videos.map((v: Args) => ({
        ...v,
        destinations: Array.isArray(v?.destinations)
          ? v.destinations.map((d: Args) => ({ ...d, at: d?.at === undefined ? undefined : futureTime(d.at) }))
          : v?.destinations,
      }));
      const { id, workspace, count } = await ctx.json<{ id: string; workspace: string; count: number }>(path + "/review", "POST", { videos });
      const query = new URLSearchParams({ review: id });
      if (workspace) query.set("ws", workspace);
      const href = "/finals?" + query;
      const link = ctx.origin + href;
      return { count, href, link, appLink: "creatortoolset://open?link=" + encodeURIComponent(link) };
    },
    finals_schedule: async (a, ctx) => {
      const { id, revision } = a;
      if ((id || revision || a.cancel) && (!id || !revision)) throw new ToolError("Use the schedule id and revision from finals_calendar.");
      if (a.cancel === true) return ctx.json(path + "/cancel", "POST", { id, revision });
      if (!Array.isArray(a.plans) || !a.plans.length) throw new ToolError("Give a plan for each account.");
      const home = await ctx.json<SocialHome>(path);
      const lines: string[] = [];
      const plans = a.plans.map((p: Omit<Plan, "at"> & { at: string }) => {
        const at = futureTime(p.at);
        const account = home.accounts.find((x) => x.key === p.account);
        const video = home.videos.find((x) => x.itemId === p.itemId && x.versionId === p.versionId);
        if (!account || !video) throw new ToolError("Check the version and account in finals_calendar.");
        if (typeof p.caption !== "string" || p.caption.length > POST_LIMIT)
          throw new ToolError("Give a caption of up to " + POST_LIMIT + " characters.");
        if (p.trial !== undefined && (account.platform !== "instagram" || !TRIALS.includes(p.trial)))
          throw new ToolError("Choose an Instagram account for a trial.");
        const reviewedTitle = account.platform === "youtube" ? shortTitle(p.caption, video.label) : undefined;
        lines.push(
          video.title +
            " · " +
            video.label +
            " → " +
            destinationName(account) +
            " · " +
            new Date(at).toISOString() +
            (reviewedTitle ? " · Public Short · " + reviewedTitle : p.trial ? " · Trial (" + p.trial + ")" : " · Public Reel") +
            (p.lateMinutes ? " · Skip after " + p.lateMinutes + " min" : " · Send even if late") +
            "\n" +
            p.caption,
        );
        if (p.reviewedTitle !== undefined && p.reviewedTitle !== reviewedTitle) throw new ToolError("The YouTube title changed. Review it again.");
        if (reviewedTitle) p.reviewedTitle = reviewedTitle;
        return { ...p, at };
      });
      await ctx.sure("Schedule these posts?\n" + lines.join("\n"));
      return ctx.json(path + "/schedule", "POST", { plans, id, revision });
    },
    finals_reply_rule: async (a, ctx) => {
      const { id, revision } = a;
      if ((id || revision) && (!id || !revision)) throw new ToolError("Use the rule id and revision from finals_calendar.");
      const rule: RuleInput = {
        account: String(a.account),
        keywords: String(a.keywords ?? ""),
        message: String(a.message ?? ""),
        post: String(a.post ?? ""),
        enabled: a.enabled === true,
      };
      if (rule.enabled) {
        const home = await ctx.json<SocialHome>(path);
        const account = home.accounts.find((x) => x.key === rule.account);
        if (!account) throw new ToolError("Check the account in finals_calendar.");
        await ctx.sure(
          "Enable automatic private replies on " +
            destinationName(account) +
            " for " +
            (rule.post || "the latest 25 posts") +
            "?\nKeywords: " +
            rule.keywords +
            "\nReply: " +
            rule.message,
        );
      }
      return ctx.json(path + "/rules", "POST", { id, revision, rule });
    },
    finals_social_report: async (a, ctx) => {
      if (!["posts", "audience", "trials", "ads", "insights"].includes(String(a.report))) throw new ToolError("Choose posts, audience, trials, insights or ads.");
      const query = new URLSearchParams({ account: String(a.account) });
      if (a.report === "insights" && a.timezone !== undefined) {
        if (typeof a.timezone !== "string" || !validTimezone(a.timezone)) throw new ToolError("Choose a time zone for the report.");
        query.set("timezone", a.timezone);
      }
      // The transport treats a top-level array as MCP content blocks, not report rows.
      const report = await ctx.json<unknown>(path + "/" + a.report + "?" + query);
      return Array.isArray(report) ? { [String(a.report)]: report } : report;
    },
  },
  work: (name, _a, result) => {
    if (name !== "finals_prepare_review" || typeof result.href !== "string") return null;
    const count = Number(result.count);
    return {
      card: {
        id: "finals-review:" + result.href,
        kind: "link",
        title: "Review in Finals",
        href: result.href,
        status: "done",
        detail: count === 1 ? "1 video to check" : count + " videos to check",
      },
    };
  },
  steps: {
    finals_calendar: "Reading your social calendar",
    finals_prepare_review: "Preparing a batch to review",
    finals_schedule: "Updating your social calendar",
    finals_reply_rule: "Setting up comment replies",
    finals_social_report: "Reading social results",
  },
};
