import { destinationName, type Plan, type RuleInput, type SocialHome } from "../../contracts/social";
import { ToolError, type ToolModule } from "./types";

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
    trial: { type: "string", enum: ["manual", "auto"] },
  },
  required: ["itemId", "versionId", "account", "at", "caption"],
};

export const socialTools: ToolModule = {
  defs: [
    {
      name: "finals_calendar",
      description:
        "List the workspace’s Finals videos, connected publishing accounts, calendar and comment reply rules. Use the exact itemId, versionId, account key and revision in edits. Times are ISO UTC.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "finals_schedule",
      description:
        "Schedule one or more public Reels, with a caption and future time per account. Only Instagram supports trial. Edit a pending schedule with id, revision and one plan. To cancel supply cancel=true, id and revision. Never deletes a published post.",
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
        "Read recent posts for a reply rule, audience questions and ideas from comments and messages, Instagram trial metrics by media ID, or 30 days of attributed ad purchases. Use an account key from finals_calendar.",
      inputSchema: {
        type: "object",
        properties: { account: str, report: { type: "string", enum: ["posts", "audience", "trials", "ads"] } },
        required: ["account", "report"],
      },
    },
  ],
  handlers: {
    finals_calendar: async (_a, ctx) => {
      const home = await ctx.json<SocialHome>(path);
      return { ...home, posts: home.posts.map((p) => ({ ...p, at: new Date(p.at).toISOString() })), link: ctx.origin + "/finals/social/calendar" };
    },
    finals_schedule: async (a, ctx) => {
      const { id, revision } = a;
      if ((id || revision || a.cancel) && (!id || !revision)) throw new ToolError("Use the schedule id and revision from finals_calendar.");
      if (a.cancel === true) return ctx.json(path + "/cancel", "POST", { id, revision });
      if (!Array.isArray(a.plans) || !a.plans.length) throw new ToolError("Give a plan for each account.");
      const home = await ctx.json<SocialHome>(path);
      const lines: string[] = [];
      const plans = a.plans.map((p: Omit<Plan, "at"> & { at: string }) => {
        const at = Date.parse(p.at);
        if (!/T.+(?:Z|[+-]\d\d:\d\d)$/i.test(p.at) || !(at > Date.now())) throw new ToolError("Give a future date and time with a time zone offset.");
        const account = home.accounts.find((x) => x.key === p.account);
        const video = home.videos.find((x) => x.itemId === p.itemId && x.versionId === p.versionId);
        if (!account || !video) throw new ToolError("Check the version and account in finals_calendar.");
        lines.push(
          video.title +
            " · " +
            video.label +
            " → " +
            destinationName(account) +
            " · " +
            p.at +
            (p.trial ? " · Trial (" + p.trial + ")" : " · Public Reel") +
            "\n" +
            p.caption,
        );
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
      if (!["posts", "audience", "trials", "ads"].includes(String(a.report))) throw new ToolError("Choose posts, audience, trials or ads.");
      return ctx.json(path + "/" + a.report + "?account=" + encodeURIComponent(String(a.account)));
    },
  },
  steps: {
    finals_calendar: "Reading your social calendar",
    finals_schedule: "Updating your social calendar",
    finals_reply_rule: "Setting up comment replies",
    finals_social_report: "Reading social results",
  },
};
