import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildExportMarkdown,
  defaultObsidianSettings,
  demoteHeadings,
  normalizeObsidianConfig,
  obsidianExports,
  obsidianOverrideFrom,
  obsidianPieces,
  obsidianReelExport,
  obsidianStatus,
  parseObsidianSettings,
  sessionStatusOf,
  setObsidianFormat,
  setObsidianStatusLabels,
} from "./export";
import { installTestPlugin } from "./export-test-plugin";
import type { DraftMeta, Document } from "./types";

// the vault side runs with a test plug-in's status values and format, as a plug-in with its own vault would set them
beforeEach(() => installTestPlugin());
afterEach(() => {
  setObsidianStatusLabels(null);
  setObsidianFormat(null);
});

const draft = (over: Partial<DraftMeta>): DraftMeta => ({
  id: "d1",
  kind: "reel",
  title: "Pool safety",
  frameworkIds: [],
  prompt: "",
  includeNotes: true,
  sourceIds: [],
  status: "ready",
  chars: 10,
  createdAt: Date.UTC(2026, 8, 14),
  ...over,
});

describe("export markdown", () => {
  it("demotes headings", () => {
    expect(demoteHeadings("# A\n## B\ntext # not")).toBe("## A\n### B\ntext # not");
  });

  it("assembles notes, sources and ready drafts", () => {
    const md = buildExportMarkdown(
      { title: "Pools", createdAt: 0 },
      "my notes",
      [{ handle: "coach", kind: "reel", url: "https://x/1", note: "hook" }],
      [
        { draft: draft({}), markdown: "# Pool safety\n## Hook\nhi" },
        { draft: draft({ id: "d2", status: "error" }), markdown: "" },
      ],
    );
    expect(md).toContain("# Pools\n\n## Notes\n\nmy notes\n\n## Sources\n\n- @coach — reel — https://x/1 — hook");
    expect(md).toContain("### Pool safety — Reel script — 2026-09-14");
    expect(md).toContain("### Pool safety\n#### Hook\nhi");
    expect(md.split("### Pool safety").length).toBe(3);
  });
});

describe("obsidian reel export", () => {
  const reel = {
    id: "r1",
    kind: "reel",
    title: "Reel script",
    blocks: [{ id: "b1", text: "Para 1", author: "ai", at: 0 }, { id: "b2", text: "Para 2\n\nPara 3", author: "ai", at: 0 }],
    hooks: [
      { id: "h1", text: "Closing her mouth?", author: "ai", at: 0 },
      { id: "h2", text: "Wait for it", author: "ai", at: 0 },
    ],
  } as unknown as Document;

  it("maps the Workshop status to the plug-in's status values, and back", () => {
    expect(obsidianStatus("writing")).toBe("✍️ Writing");
    expect(obsidianStatus("published")).toBe("✅ Published");
    expect(obsidianStatus("shelved")).toBe("📁 Shelved");
    expect(obsidianStatus(undefined)).toBe("💡 Idea");
    expect(sessionStatusOf("🎥 Filming")).toBe("production");
    expect(sessionStatusOf("Filming")).toBeUndefined();
  });

  it("with no plug-in, the export uses generic labels, and the null hook puts them back", () => {
    setObsidianStatusLabels(null);
    expect(obsidianStatus("production")).toBe("Filming");
    expect(obsidianStatus("toPost")).toBe("Ready to post");
    expect(obsidianStatus(undefined)).toBe("Idea");
    expect(sessionStatusOf("Filming")).toBe("production");
    expect(sessionStatusOf("🎥 Filming")).toBeUndefined();
  });

  it("writes the note with the exact shape and the session title as filename", () => {
    const out = obsidianReelExport({ title: "15MinuteRule", status: "writing" }, [reel], "2026-11-05");
    expect(out).toEqual({
      filename: "15MinuteRule.md",
      markdown: "---\nchange: 2026-11-05\ndetails:\nselector.Status: ✍️ Writing\nselector.Media: 🎞️ Reel\n---\n// Closing her mouth?\n// Wait for it\n\nPara 1\n\nPara 2\n\nPara 3\n",
      pictures: [],
    });
  });

  it("returns null without a reel script", () => {
    expect(obsidianReelExport({ title: "X", status: "draft" }, [{ ...reel, kind: "carousel" } as Document], "2026-11-05")).toBeNull();
  });
});

describe("obsidian reel export with pictures", () => {
  const pic = (id: string) => `![Morgan's message](pic:${id})`;
  const reel = {
    id: "r1",
    kind: "reel",
    title: "Reel script",
    blocks: [{ id: "b1", text: `Before\n\n${pic("pic001")}\n\nAfter ${pic("pic002")}`, author: "user", at: 0 }, { id: "b2", text: pic("pic001"), author: "user", at: 0 }],
    hooks: [{ id: "h1", text: `Look ${pic("pic002")}`, author: "ai", at: 0 }],
  } as unknown as Document;

  it("turns each picture token into an Obsidian embed, numbered in order, and lists the files for the zip", () => {
    const out = obsidianReelExport({ title: "Strength training", status: "ready" }, [reel], "2026-11-05", new Map([["pic001", "image/jpeg"], ["pic002", "image/png"]]));
    expect(out).not.toBeNull();
    // hooks come before the script, so p2 is picture 1
    expect(out!.filename).toBe("Strength training.md");
    expect(out!.pictures).toEqual([
      { id: "pic002", file: "Strength training 1.png", type: "image/png" },
      { id: "pic001", file: "Strength training 2.jpg", type: "image/jpeg" },
    ]);
    expect(out!.markdown).toBe(
      "---\nchange: 2026-11-05\ndetails:\nselector.Status: 👍 Ready\nselector.Media: 🎞️ Reel\n---\n// Look ![[Strength training 1.png]]\n\nBefore\n\n![[Strength training 2.jpg]]\n\nAfter ![[Strength training 1.png]]\n\n![[Strength training 2.jpg]]\n",
    );
  });

  it("drops a token whose picture is gone and leaves no file for it", () => {
    const out = obsidianReelExport({ title: "Strength training", status: "ready" }, [reel], "2026-11-05", new Map([["pic002", "image/png"]]));
    expect(out!.pictures.map((p) => p.file)).toEqual(["Strength training 1.png"]);
    expect(out!.markdown).not.toContain("pic:");
    expect(out!.markdown).toContain("// Look ![[Strength training 1.png]]");
  });

  it("is the same plain note when the reel has no pictures", () => {
    const plain = { ...reel, blocks: [{ id: "b1", text: "Just words", author: "user", at: 0 }], hooks: [] } as unknown as Document;
    const out = obsidianReelExport({ title: "Strength training", status: "ready" }, [plain], "2026-11-05");
    expect(out!.pictures).toEqual([]);
    expect(out!.markdown).toBe("---\nchange: 2026-11-05\ndetails:\nselector.Status: 👍 Ready\nselector.Media: 🎞️ Reel\n---\nJust words\n");
  });
});

describe("a session with a reel and a carousel", () => {
  it("exports two notes named -Reel and -Carousel, the carousel's slides apart and marked CAROUSEL", () => {
    const reel = { id: "r1", kind: "reel", title: "Reel", blocks: [{ id: "b1", text: "The script.", author: "user", at: 0 }], hooks: [{ id: "h1", text: "A hook", author: "user", at: 0 }] };
    const carousel = { id: "c1", kind: "carousel", title: "Carousel", blocks: [{ id: "b1", text: "Slide one", author: "user", at: 0 }, { id: "b2", text: "Slide two\nsecond line", author: "user", at: 0 }] };
    const notes = obsidianExports({ title: "TinyStory", status: "production" }, [reel, carousel] as never, "2026-11-05");
    expect(notes.map((n) => n.filename)).toEqual(["TinyStory-Reel.md", "TinyStory-Carousel.md"]);
    expect(notes[0]!.markdown).toBe("---\nchange: 2026-11-05\ndetails:\nselector.Status: 🎥 Filming\nselector.Media: 🎞️ Reel\n---\n// A hook\n\nThe script.\n");
    expect(notes[1]!.markdown).toBe("---\nchange: 2026-11-05\ndetails: CAROUSEL\nselector.Status: 🎥 Filming\nselector.Media: 🎪 Carousel\n---\nSlide one\n\n---\n\nSlide two\nsecond line\n");
    // one piece alone keeps the plain name
    expect(obsidianExports({ title: "TinyStory", status: "writing" }, [carousel] as never, "2026-11-05")[0]!.filename).toBe("TinyStory.md");
  });
});

describe("obsidian format is a hook", () => {
  const reel = { id: "r1", kind: "reel", title: "Reel", blocks: [{ id: "b1", text: "The script.", author: "user", at: 0 }], hooks: [{ id: "h1", text: "A hook", author: "user", at: 0 }] };
  const carousel = { id: "c1", kind: "carousel", title: "Carousel", blocks: [{ id: "b1", text: "Slide one", author: "user", at: 0 }] };

  it("with no plug-in, the public default is generic: change, status and media, the media value per kind", () => {
    setObsidianStatusLabels(null);
    setObsidianFormat(null);
    const notes = obsidianPieces({ title: "TinyStory", status: "production" }, [reel, carousel] as never, "2026-11-05");
    expect(notes[0]!.markdown).toBe("---\nchange: 2026-11-05\nstatus: Filming\nmedia: reel\n---\n// A hook\n\nThe script.\n");
    expect(notes[1]!.markdown).toBe("---\nchange: 2026-11-05\nstatus: Filming\nmedia: carousel\n---\nSlide one\n");
    expect(notes[0]!.media).toBe("reel");
  });

  it("a plug-in's format sets the media value for each kind", () => {
    const notes = obsidianPieces({ title: "TinyStory", status: "production" }, [reel, carousel] as never, "2026-11-05");
    expect(notes[0]!.media).toBe("🎞️ Reel");
    expect(notes[1]!.media).toBe("🎪 Carousel");
  });

  it("the test plug-in's format writes the vault's own note byte for byte (reel, carousel, a session with both)", () => {
    installTestPlugin();
    const notes = obsidianExports({ title: "TinyStory", status: "production" }, [reel, carousel] as never, "2026-11-05");
    expect(notes.map((n) => n.markdown)).toEqual([
      "---\nchange: 2026-11-05\ndetails:\nselector.Status: 🎥 Filming\nselector.Media: 🎞️ Reel\n---\n// A hook\n\nThe script.\n",
      "---\nchange: 2026-11-05\ndetails: CAROUSEL\nselector.Status: 🎥 Filming\nselector.Media: 🎪 Carousel\n---\nSlide one\n",
    ]);
  });

  it("a plug-in can add a property the default lacks, in the place it chooses", () => {
    setObsidianFormat({
      media: { reel: "Reel", carousel: "Carousel" },
      frontmatter: ({ day, status, media }) => [["tags", "workshop"], ["date", day], ["status", status], ["kind", media]],
    });
    const out = obsidianReelExport({ title: "Hooks", status: "ready" }, [reel as never], "2026-11-05");
    expect(out!.markdown.startsWith("---\ntags: workshop\ndate: 2026-11-05\nstatus: 👍 Ready\nkind: Reel\n---\n")).toBe(true);
  });
});

describe("obsidian ad copy export", () => {
  const reel = { id: "r1", kind: "reel", title: "Reel", blocks: [{ id: "b1", text: "The script.", author: "user", at: 0 }] };
  const carousel = { id: "c1", kind: "carousel", title: "Carousel", blocks: [{ id: "b1", text: "Slide one", author: "user", at: 0 }] };
  const singleAd = { id: "a1", kind: "ad", title: "Ad copy", blocks: [{ id: "b1", text: "Headline\n\nBody copy", author: "user", at: 0 }] };
  const multiAd = {
    id: "a2",
    kind: "ad",
    title: "Ad copy",
    blocks: [
      { id: "b1", text: "Version one", author: "user", at: 0 },
      { id: "b2", text: "Version two", author: "user", at: 0 },
    ],
  };

  it("exports a single-version ad without a separator, and separates multiple versions with ---", () => {
    const one = obsidianExports({ title: "ClosingWindow", status: "production" }, [singleAd as never], "2026-09-14");
    expect(one).toHaveLength(1);
    expect(one[0]!.filename).toBe("ClosingWindow.md");
    expect(one[0]!.markdown).toBe(
      "---\nchange: 2026-09-14\ndetails:\nselector.Status: 🎥 Filming\nselector.Media: 📢 Ad\n---\nHeadline\n\nBody copy\n",
    );

    const many = obsidianExports({ title: "HolidayAd", status: "production" }, [multiAd as never], "2026-11-30");
    expect(many[0]!.markdown).toBe(
      "---\nchange: 2026-11-30\ndetails:\nselector.Status: 🎥 Filming\nselector.Media: 📢 Ad\n---\nVersion one\n\n---\n\nVersion two\n",
    );
  });

  it("names pieces -Reel, -Carousel and -Ad when a session has several, and falls back to 'ad' if a plug-in omits media.ad", () => {
    const all = obsidianExports({ title: "Launch", status: "ready" }, [reel, carousel, singleAd] as never, "2026-11-30");
    expect(all.map((n) => n.filename)).toEqual(["Launch-Reel.md", "Launch-Carousel.md", "Launch-Ad.md"]);

    setObsidianFormat({
      media: { reel: "Reel", carousel: "Carousel" },
      frontmatter: ({ day, status, media }) => [["change", day], ["status", status], ["media", media]],
    });
    const fallback = obsidianPieces({ title: "Launch", status: "ready" }, [singleAd as never], "2026-11-30");
    expect(fallback[0]!.media).toBe("ad");
    expect(fallback[0]!.markdown).toContain("media: ad\n");
  });
});

describe("per-account obsidian settings", () => {
  const reel = { id: "r1", kind: "reel", title: "Reel", blocks: [{ id: "b1", text: "Script.", author: "user", at: 0 }] };
  const carousel = { id: "c1", kind: "carousel", title: "Carousel", blocks: [{ id: "b1", text: "Slide.", author: "user", at: 0 }] };
  const ad = { id: "a1", kind: "ad", title: "Ad", blocks: [{ id: "b1", text: "Ad copy.", author: "user", at: 0 }] };

  it("reads active defaults from either the generic format or a plug-in, as a template", () => {
    const fromPlugin = defaultObsidianSettings();
    expect(fromPlugin.template).toBe("change: {{date}}\ndetails:\nselector.Status: {{status}}\nselector.Media: {{media}}");
    // a kind the plug-in has no value for takes the generic one
    expect(fromPlugin.media).toEqual({ reel: "🎞️ Reel", carousel: "🎪 Carousel", ad: "📢 Ad", youtube: "youtube", newsletter: "newsletter", thread: "thread", article: "article", free: "draft" });
    expect(fromPlugin.dateFormat).toBe("YYYY-MM-DD");
    expect(fromPlugin.statuses.production).toBe("🎥 Filming");

    setObsidianStatusLabels(null);
    setObsidianFormat(null);
    const generic = defaultObsidianSettings();
    expect(generic.template).toBe("change: {{date}}\nstatus: {{status}}\nmedia: {{media}}");
    expect(generic.media).toMatchObject({ reel: "reel", carousel: "carousel", ad: "ad", youtube: "youtube", free: "draft" });
    expect(generic.statuses.production).toBe("Filming");
  });

  it("validates settings and writes any YAML from the template, with the status map", () => {
    setObsidianStatusLabels(null);
    setObsidianFormat(null);
    const base = defaultObsidianSettings();

    expect(() => parseObsidianSettings({ ...base, template: "  " })).toThrow();
    expect(() => parseObsidianSettings({ ...base, template: "---\nstatus: {{status}}" })).toThrow();
    expect(parseObsidianSettings({ ...base, media: { reel: "Video", ad: "   " } }).media).toMatchObject({ reel: "Video", carousel: "carousel", ad: "ad", youtube: "youtube" });
    expect(() => parseObsidianSettings({ ...base, statuses: { ...base.statuses, production: "line1\nline2" } })).toThrow();

    const parsed = parseObsidianSettings({
      ...base,
      template: "type: script\r\ntags:\n  - workshop\n  - {{media}}\nstage: \"{{status}}\"\nupdated: {{date}}\n\n",
      media: { reel: "Video", carousel: "Slides", ad: "Paid Ad" },
      statuses: { ...base.statuses, production: "🎥 Filming" },
    });
    const override = obsidianOverrideFrom(parsed)!;
    const pieces = obsidianPieces({ title: "Promo", status: "production" }, [reel, carousel, ad] as never, "2026-11-30", undefined, override);
    expect(pieces[0]!.markdown).toBe("---\ntype: script\ntags:\n  - workshop\n  - Video\nstage: \"🎥 Filming\"\nupdated: 2026-11-30\n---\nScript.\n");
    expect(pieces[1]!.media).toBe("Slides");
    expect(pieces[2]!.markdown).toContain("  - Paid Ad\n");
    expect(obsidianStatus("production", override.statuses)).toBe("🎥 Filming");
    expect(sessionStatusOf("🎥 Filming", override.statuses)).toBe("production");
  });

  it("fills every value a template names, dates by the account's format, and quotes a title YAML would misread", () => {
    setObsidianStatusLabels(null);
    setObsidianFormat(null);
    const override = obsidianOverrideFrom(
      parseObsidianSettings({
        ...defaultObsidianSettings(),
        dateFormat: "DD.MM.YYYY",
        template: "title: {{title}}\nsaved: {{date}}\ncreated: {{created}}\nbrand: {{workspace}}\nhook: {{hook}}\nwords: {{words}}\ncaption: {{caption}}",
      }),
    )!;
    const piece = { ...reel, blocks: [{ id: "b1", text: "Stop scrolling.\nThree stretches.", author: "user", at: 0 }], caption: { text: "Save this\nfor later", author: "user", at: 0 } };
    const session = { title: "Mornings: the routine", status: "ready" as const, createdAt: Date.UTC(2026, 10, 3), workspace: "Tiny Acrobatics" };
    expect(obsidianPieces(session, [piece] as never, "2026-11-30", undefined, override)[0]!.frontmatter).toBe(
      '---\ntitle: "Mornings: the routine"\nsaved: 30.11.2026\ncreated: 03.11.2026\nbrand: Tiny Acrobatics\nhook: Stop scrolling.\nwords: 4\ncaption: "Save this\\nfor later"\n---\n',
    );
  });

  it("every kind of piece becomes a note (Anything else only alone), with its own media value", () => {
    setObsidianStatusLabels(null);
    setObsidianFormat(null);
    const youtube = { id: "y1", kind: "youtube", title: "YouTube script", blocks: [{ id: "b1", text: "Intro.\n\nPart one.", author: "user", at: 0 }] };
    const free = { id: "f1", kind: "free", title: "Draft", blocks: [{ id: "b1", text: "Loose idea.", author: "user", at: 0 }] };
    const notes = obsidianPieces({ title: "Launch", status: "ready" }, [reel, youtube, free] as never, "2026-11-30");
    expect(notes.map((n) => n.filename)).toEqual(["Launch-Reel.md", "Launch-YouTube.md"]);
    expect(obsidianPieces({ title: "Launch", status: "ready" }, [free] as never, "2026-11-30").map((n) => n.filename)).toEqual(["Launch.md"]);
    expect(notes[1]!.markdown).toBe("---\nchange: 2026-11-30\nstatus: Ready\nmedia: youtube\n---\nIntro.\n\nPart one.\n");
  });

  it("a reel's {{hook}} is its first hook line", () => {
    setObsidianStatusLabels(null);
    setObsidianFormat(null);
    const override = obsidianOverrideFrom(parseObsidianSettings({ ...defaultObsidianSettings(), template: "hook: {{hook}}" }))!;
    const hooked = { ...reel, hooks: [{ id: "h1", text: "Wait for it", author: "ai", at: 0 }] };
    expect(obsidianPieces({ title: "T", status: "ready" }, [hooked] as never, "2026-11-30", undefined, override)[0]!.frontmatter).toBe("---\nhook: Wait for it\n---\n");
  });

  it("turns settings saved as property names into a template", () => {
    const cfg = normalizeObsidianConfig({
      enabled: true,
      customFrontmatter: true,
      format: { dateProperty: "updated", detailsProperty: "", statusProperty: "stage", mediaProperty: "format", media: { reel: "Video" } },
    });
    expect(cfg.format?.template).toBe("updated: {{date}}\nstage: {{status}}\nformat: {{media}}");
  });

  it("fills missing keys in a partial stored obsidian config from current defaults", () => {
    const cfg = normalizeObsidianConfig({
      enabled: true,
      customFrontmatter: true,
      format: {
        dateProperty: "updated",
        media: { reel: "Video" },
        statuses: { production: "Shooting" },
      },
    });
    expect(cfg.enabled).toBe(true);
    expect(cfg.customFrontmatter).toBe(true);
    expect(cfg.format?.template).toBe("updated: {{date}}");
    expect(cfg.format?.media).toMatchObject({ reel: "Video", carousel: "🎪 Carousel", ad: "📢 Ad", article: "article" });
    expect(cfg.format?.dateFormat).toBe("YYYY-MM-DD");
    expect(cfg.format?.statuses.production).toBe("Shooting");
    expect(cfg.format?.statuses.draft).toBe("💡 Idea");
    expect(cfg.format?.statuses.toPost).toBe("📤 Ready to post");
  });

  it("supports per-kind frontmatter templates and preserves legacy per-kind details values on migration", () => {
    setObsidianStatusLabels(null);
    setObsidianFormat(null);
    const base = defaultObsidianSettings();

    // Modern settings with per-kind templates (carousel + ad customized, reel uses default template, youtube falls back)
    const parsed = parseObsidianSettings({
      ...base,
      template: "change: {{date}}\nstatus: {{status}}\nmedia: {{media}}",
      templates: {
        carousel: "change: {{date}}\ndetails: CAROUSEL\nstatus: {{status}}\nmedia: {{media}}",
        ad: "change: {{date}}\ncampaign: paid\nstatus: {{status}}\nmedia: {{media}}",
        reel: "   ", // empty override is ignored and falls back to base template
      },
    });
    expect(parsed.templates).toEqual({
      carousel: "change: {{date}}\ndetails: CAROUSEL\nstatus: {{status}}\nmedia: {{media}}",
      ad: "change: {{date}}\ncampaign: paid\nstatus: {{status}}\nmedia: {{media}}",
    });
    expect(() => parseObsidianSettings({ ...base, templates: { carousel: "---\nstatus: {{status}}" } })).toThrow();

    const override = obsidianOverrideFrom(parsed)!;
    const youtube = { id: "y1", kind: "youtube", title: "YouTube", blocks: [{ id: "b1", text: "YT.", author: "user", at: 0 }] };
    const pieces = obsidianPieces({ title: "Campaign", status: "ready" }, [reel, carousel, ad, youtube] as never, "2026-11-30", undefined, override);
    expect(pieces[0]!.frontmatter).toBe("---\nchange: 2026-11-30\nstatus: Ready\nmedia: reel\n---\n");
    expect(pieces[1]!.frontmatter).toBe("---\nchange: 2026-11-30\ndetails: CAROUSEL\nstatus: Ready\nmedia: carousel\n---\n");
    expect(pieces[2]!.frontmatter).toBe("---\nchange: 2026-11-30\ncampaign: paid\nstatus: Ready\nmedia: ad\n---\n");
    expect(pieces[3]!.frontmatter).toBe("---\nchange: 2026-11-30\nstatus: Ready\nmedia: youtube\n---\n");

    // Legacy property-name config with per-kind details values migrates without dropping non-reel details
    const migrated = normalizeObsidianConfig({
      enabled: true,
      customFrontmatter: true,
      format: {
        dateProperty: "change",
        detailsProperty: "details",
        details: { reel: "", carousel: "CAROUSEL", ad: "AD-COPY" },
        statusProperty: "status",
        mediaProperty: "media",
      },
    });
    expect(migrated.format?.template).toBe("change: {{date}}\ndetails:\nstatus: {{status}}\nmedia: {{media}}");
    expect(migrated.format?.templates).toEqual({
      carousel: "change: {{date}}\ndetails: CAROUSEL\nstatus: {{status}}\nmedia: {{media}}",
      ad: "change: {{date}}\ndetails: AD-COPY\nstatus: {{status}}\nmedia: {{media}}",
    });
    const migratedOverride = obsidianOverrideFrom(migrated.format ?? null)!;
    const migratedPieces = obsidianPieces({ title: "Legacy", status: "ready" }, [reel, carousel, ad] as never, "2026-11-30", undefined, migratedOverride);
    expect(migratedPieces[0]!.frontmatter).toBe("---\nchange: 2026-11-30\ndetails:\nstatus: Ready\nmedia: reel\n---\n");
    expect(migratedPieces[1]!.frontmatter).toBe("---\nchange: 2026-11-30\ndetails: CAROUSEL\nstatus: Ready\nmedia: carousel\n---\n");
    expect(migratedPieces[2]!.frontmatter).toBe("---\nchange: 2026-11-30\ndetails: AD-COPY\nstatus: Ready\nmedia: ad\n---\n");
  });
});
