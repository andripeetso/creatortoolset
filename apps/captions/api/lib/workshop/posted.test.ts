import { describe, expect, it } from "vitest";
import { sessionsIndex, type OwnPost } from "./folder";
import { likelyPosts, linkCandidates, matchPosted, postedFromUrl, postText, postWords, tfidf, tokenizeWords } from "./posted";

const DAY = 86_400_000;
const post = (shortcode: string, takenAt: number, caption: string, extra: Partial<OwnPost> = {}): OwnPost =>
  ({ item: { shortcode, url: `https://www.instagram.com/p/${shortcode}/`, kind: "carousel", takenAt, caption, counts: {}, insights: { views: 20000, saved: 300, shares: 100 } }, from: "feed", ...extra }) as OwnPost;
const session = (id: string, createdAt: number, postedNot?: string[]) => ({ id, createdAt, postedNot });

const BEANS = "Coffee tastes sweeter next to the window. Most roasters have left the light out. Morning sun at the counter was linked to fewer rushed cups and fewer burnt batches.";
const TOOLS = "Our kitchen has its own knives and peelers, and it has used both since day one. Kitchen tools can be sharpened.";
const STALE = "Why bread goes stale fast: a cold fridge dries the crumb, and a warm counter moulds it.";

describe("tokenizeWords & tfidf", () => {
  it("handles unicode, curly apostrophes, meaningful 2-char tokens, stopwords, and light suffix stemming", () => {
    const toks = tokenizeWords("Baker’s café routine: AI & IG ad tips while kneading, walked slowly, boxes and stories!");
    expect(toks).toContain("baker");
    expect(toks).toContain("café");
    expect(toks).toContain("ai");
    expect(toks).toContain("ig");
    expect(toks).toContain("ad");
    expect(toks).toContain("knead");
    expect(toks).toContain("walk");
    expect(toks).toContain("slow");
    expect(toks).toContain("box");
    expect(toks).toContain("story");
    expect(toks).not.toContain("and");
    expect(toks).not.toContain("while");
  });

  it("computes smooth OOV-safe TF-IDF strictly over the corpus without crashing on unseen terms", () => {
    const { vec, cos } = tfidf(["sourdough starter hydration"]);
    const docVec = vec("sourdough starter hydration");
    const qVec = vec("sourdough unseenxyz");
    expect(docVec.size).toBeGreaterThan(0);
    expect(Number.isFinite(cos(docVec, qVec))).toBe(true);
    expect(cos(docVec, qVec)).toBeGreaterThan(0);
    expect(cos(docVec, vec("completely unseenxyz"))).toBe(0);
  });
});

describe("postWords", () => {
  it("indexes reel transcripts from p.markdown while stripping timestamps, URLs, boilerplate, and audience comments", () => {
    const reel = post("REEL1", 10 * DAY, "Short caption", {
      markdown: [
        "# @creator — Instagram reel",
        "",
        "Source: https://www.instagram.com/reel/REEL1/",
        "Published: 2026-01-10",
        "Numbers: 50K plays · 1K likes",
        "",
        "## Caption",
        "",
        "Short caption",
        "",
        "## Slides",
        "",
        "### Slide 1 (video, 0:42)",
        "Transcript:",
        "",
        "[0:00] Most home cooks buy ten gadgets before sharpening their chef knife.",
        "",
        "## Comments",
        "",
        "- **@fan** (5 likes): Totally unrelated trampoline comment",
      ].join("\n"),
    });
    const words = postWords(reel);
    expect(words).toContain("Most home cooks buy ten gadgets before sharpening their chef knife.");
    expect(words).not.toContain("https://");
    expect(words).not.toContain("[0:00]");
    expect(words).not.toContain("trampoline");

    const text = postText(reel);
    expect(text.split("\n")[0]).toBe("Most home cooks buy ten gadgets before sharpening their chef knife.");
    expect(text).not.toContain("# @creator");
    expect(text).not.toContain("trampoline");
  });

  it("postText strips AI Idea/Takeaway summary lines and falls back to caption when a reel has no transcript", () => {
    const withSummary = post("REEL2", 10 * DAY, "Short caption", {
      markdown: [
        "# @creator — Instagram reel",
        "Source: https://www.instagram.com/reel/REEL2/",
        "Idea: Knife maintenance",
        "Takeaway: Sharp blades cut cleanly",
        "## Slides",
        "### Slide 1 (video, 0:30)",
        "Hook: Stop buying dull knives",
        "Transcript:",
        "[0:00] Most home cooks never hone their blade.",
      ].join("\n"),
    });
    expect(postText(withSummary).split("\n")[0]).toBe("Stop buying dull knives");
    expect(postText(withSummary)).not.toContain("Knife maintenance");

    const captionOnly = post("REEL3", 10 * DAY, "Plain caption opening", {
      markdown: "# @creator — Instagram reel\n\n## Caption\n\nPlain caption opening",
    });
    expect(postText(captionOnly)).toBe("Plain caption opening");
  });
});

describe("likelyPosts", () => {
  const posts = [post("TOOLS1", 3 * DAY, TOOLS), post("NEW1", 12 * DAY, "Something else entirely"), post("NEW2", 11 * DAY, "Another unrelated caption"), post("STALE1", 2 * DAY, STALE)];

  it("puts the post matching the description first, then the newest", () => {
    const got = likelyPosts(TOOLS, posts, [], 3);
    expect(got.map((g) => [g.post.item.shortcode, g.match])).toEqual([["TOOLS1", true], ["NEW1", false], ["NEW2", false]]);
  });

  it("offers the newest when nothing matches, and never a post already linked", () => {
    expect(likelyPosts("", posts, ["https://instagram.example/p/NEW1/"], 2).map((g) => g.post.item.shortcode)).toEqual(["NEW2", "TOOLS1"]);
  });

  it("keeps date ties in input order and marks no matches when the query has no searchable words", () => {
    const first = post("FIRST", DAY, BEANS);
    const second = post("SECOND", DAY, TOOLS);
    const linked = post("LINKED", 2 * DAY, STALE);
    expect(likelyPosts("the and 🔥", [linked, first, second], [linked.item.url])).toEqual([
      { post: first, match: false },
      { post: second, match: false },
    ]);
  });
});

describe("matchPosted", () => {
  const posts = [
    post("BEANS1", 10 * DAY, "Coffee by the window", { slides: ["Coffee tastes sweeter next to the window", "Morning sun at the counter linked to fewer rushed cups"] }),
    post("TOOLS1", 10 * DAY, TOOLS),
    post("STALE1", 2 * DAY, STALE),
  ];

  it("links each session to the post its words clearly became", () => {
    const got = matchPosted([{ meta: session("a", 5 * DAY), text: BEANS }, { meta: session("b", 5 * DAY), text: TOOLS }], posts);
    expect(got.get("a")?.item.shortcode).toBe("BEANS1");
    expect(got.get("b")?.item.shortcode).toBe("TOOLS1");
  });

  it("counts older posts in word frequencies even when only one post is eligible", () => {
    const recent = post("RECENT", 4 * DAY, "coffee grinder");
    const old = post("OLDER", DAY, "grinder beans");
    const candidate = { meta: session("a", 5 * DAY), text: "coffee beans" };
    expect(matchPosted([candidate], [recent]).size).toBe(0);
    expect(matchPosted([candidate], [old, recent]).get("a")).toBe(recent);
  });

  it("leaves tied matches open and gives the newest clear match first claim", () => {
    const first = post("FIRST", 5 * DAY, BEANS);
    const second = post("SECOND", 5 * DAY, BEANS);
    const taken = new Set<string>();
    const got = matchPosted([
      { meta: session("older", 3 * DAY), text: BEANS },
      { meta: session("newer", 4 * DAY, ["SECOND"]), text: BEANS },
      { meta: session("tied", 5 * DAY), text: BEANS },
    ], [first, second], taken);
    expect([...got]).toEqual([["newer", first], ["older", second]]);
    expect([...taken]).toEqual(["FIRST", "SECOND"]);
  });

  it("links a reel from its p.markdown transcript even when slides are missing and caption is minimal", () => {
    const reelPost = post("REEL9", 10 * DAY, "Save this", {
      markdown: "## Slides\n\n### Slide 1 (video, 0:30)\n\nTranscript:\n\n[0:00] Coffee tastes sweeter next to the window. Morning sun at the counter was linked to fewer rushed cups and fewer burnt batches.",
    });
    const got = matchPosted([{ meta: session("a", 5 * DAY), text: BEANS }], [reelPost, post("TOOLS1", 10 * DAY, TOOLS)]);
    expect(got.get("a")?.item.shortcode).toBe("REEL9");
  });

  it("never links a post older than the session, a post the author marked as not this session's, or one another session holds", () => {
    expect(matchPosted([{ meta: session("c", 5 * DAY), text: STALE }], posts).size).toBe(0);
    expect(matchPosted([{ meta: session("a", 5 * DAY, ["BEANS1"]), text: BEANS }], posts).size).toBe(0);
    expect(matchPosted([{ meta: session("a", 5 * DAY), text: BEANS }], posts, new Set(["BEANS1"])).size).toBe(0);
  });
});

describe("postedFromUrl", () => {
  it("reads Instagram, YouTube, TikTok, X, LinkedIn, Substack, and generic HTTPS post links, and refuses profile roots and invalid links", () => {
    expect(postedFromUrl("https://www.instagram.com/reel/DQx1abcDEF/?igsh=xyz")).toEqual({ shortcode: "DQx1abcDEF", url: "https://www.instagram.com/p/DQx1abcDEF/" });
    expect(postedFromUrl("instagram.com/tinyacrobatics/p/DQx1abcDEF")?.shortcode).toBe("DQx1abcDEF");
    expect(postedFromUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=5s")).toEqual({ shortcode: "yt-dQw4w9WgXcQ", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" });
    expect(postedFromUrl("https://youtu.be/dQw4w9WgXcQ")).toEqual({ shortcode: "yt-dQw4w9WgXcQ", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" });
    expect(postedFromUrl("https://www.tiktok.com/@creator/video/7345678901234567890")?.shortcode).toBe("tt-7345678901234567890");
    expect(postedFromUrl("https://x.com/someone/status/1800000000000000001")?.shortcode).toBe("x-1800000000000000001");
    expect(postedFromUrl("https://www.linkedin.com/posts/someone_topic-activity-7200000000000000000-abcd")?.shortcode).toMatch(/^li-/);
    expect(postedFromUrl("https://writer.substack.com/p/why-sleep-matters")?.shortcode).toMatch(/^sub-/);
    expect(postedFromUrl("https://example.com/articles/first-post")?.shortcode).toMatch(/^web-/);
    // refuses profile roots, bare origins, non-HTTPS, and non-URLs
    expect(postedFromUrl("https://www.instagram.com/tinyacrobatics/")).toBeNull();
    expect(postedFromUrl("https://www.youtube.com/@channel")).toBeNull();
    expect(postedFromUrl("https://example.com/")).toBeNull();
    expect(postedFromUrl("http://example.com/articles/first-post")).toBeNull();
    expect(postedFromUrl("not-a-link")).toBeNull();
  });
});

describe("sessionsIndex", () => {
  it("lists linked sessions with the post's numbers, then ones in production with no post", () => {
    const out = sessionsIndex(
      [
        { id: "aaaaaa11", title: "TinyAcrobatics", createdAt: 5 * DAY, status: "published", posted: { shortcode: "BEANS1", url: "https://www.instagram.com/p/BEANS1/", by: "auto", at: 1 } },
        { id: "bbbbbb22", title: "Knife", createdAt: 5 * DAY, status: "production" },
        { id: "cccccc33", title: "Draft", createdAt: 5 * DAY, status: "writing" },
      ],
      [post("BEANS1", 10 * DAY, BEANS)],
    )!;
    expect(out).toContain("| 1970-01-06-tinyacrobatics-aaaaaa.md | TinyAcrobatics | my-posts/1970-01-11-BEANS1.md | 20,000 | 20.0 |");
    expect(out).toContain("- 1970-01-06-knife-bbbbbb.md (Knife)");
    expect(out).not.toContain("Draft");
    expect(sessionsIndex([{ id: "cccccc33", title: "Draft", createdAt: 1, status: "writing" }], [])).toBeUndefined();
  });

  it("gives every post of a session its own row, and counts each post", () => {
    const out = sessionsIndex(
      [
        {
          id: "aaaaaa11",
          title: "TinyAcrobatics",
          createdAt: 5 * DAY,
          status: "published",
          postings: [
            { shortcode: "BEANS1", url: "https://www.instagram.com/p/BEANS1/", by: "auto", at: 1, version: "2294" },
            { shortcode: "TOOLS1", url: "https://www.instagram.com/p/TOOLS1/", by: "you", at: 2, version: "2296" },
          ],
          posted: { shortcode: "BEANS1", url: "https://www.instagram.com/p/BEANS1/", by: "auto", at: 1 },
        },
      ],
      [post("BEANS1", 10 * DAY, BEANS), post("TOOLS1", 11 * DAY, TOOLS)],
    )!;
    expect(out).toContain("# Workshop projects and the posts they became (2)");
    expect(out).toContain("| 1970-01-06-tinyacrobatics-aaaaaa.md | TinyAcrobatics | my-posts/1970-01-11-BEANS1.md | 20,000 | 20.0 |");
    expect(out).toContain("| 1970-01-06-tinyacrobatics-aaaaaa.md | TinyAcrobatics | my-posts/1970-01-12-TOOLS1.md | 20,000 | 20.0 |");
  });
});

describe("linkCandidates", () => {
  const meta = (id: string, extra: Record<string, unknown> = {}) => ({ id, createdAt: 5 * DAY, status: "editing", ...extra }) as never;

  it("leaves out a shelved session, one the author said is not this post, and a session that holds this post already", () => {
    const shelved = meta("s", { status: "shelved" });
    const notThis = meta("n", { postedNot: ["TOOLS1"] });
    const holds = meta("h", { posted: { shortcode: "TOOLS1", url: "u", by: "you", at: 1 } });
    const open = meta("o");
    expect(linkCandidates([shelved, notThis, holds, open] as never, "TOOLS1").map((m) => (m as { id: string }).id)).toEqual(["o"]);
  });
});
