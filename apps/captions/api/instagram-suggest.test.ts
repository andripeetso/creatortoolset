import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

// The posts Finals offers to link: the stored ones plus the last few the Instagram login lists. Only that login is faked.
const scratch = process.env.CT_SCRATCH_DIR ?? tmpdir();
mkdirSync(scratch, { recursive: true });
const dataDir = mkdtempSync(path.join(scratch, "ig-suggest-"));
process.env.DATA_DIR = dataDir;
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

const row = (shortcode: string, takenAt: number, caption: string) => ({ shortcode, url: `https://instagram.example/p/${shortcode}/`, kind: "reel", takenAt, caption, counts: {} });
const latest = vi.hoisted(() => vi.fn());
vi.mock("./lib/instagram/graph", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lib/instagram/graph")>()),
  graphCredsFor: (a?: { owner?: string } | null) => (a?.owner === "alex" ? { token: "t", userId: "1" } : null),
  fetchMineCatalog: latest,
}));
const { suggestOwnPosts } = await import("./instagram");

function account(id: string, owner: string, posts: unknown[]) {
  const dir = path.join(dataDir, "instagram", "accounts", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ id, igUserId: id, username: `tiny${owner}`, owner, mine: true, counts: { fetchedAt: 1 } }));
  writeFileSync(path.join(dir, "catalog.json"), JSON.stringify(posts));
}
const as = (username: string) => ({ username, role: "member" }) as never;

describe("suggestOwnPosts", () => {
  it("offers a post made after the last sync, and reads the posts once for pieces opened one after another", async () => {
    account("acc-alex", "alex", [row("OLD1", 1000, "An older post about leash walking")]);
    latest.mockResolvedValue({ items: [row("FRESH1", 9000, "Posted a minute ago"), row("OLD1", 1000, "An older post about leash walking")] });
    expect((await suggestOwnPosts(as("alex"), "", "acc-alex")).map((h) => h.shortcode)).toEqual(["FRESH1", "OLD1"]);
    expect((await suggestOwnPosts(as("alex"), "leash walking, an older post", "acc-alex")).map((h) => [h.shortcode, h.match])).toEqual([["OLD1", true], ["FRESH1", false]]);
    expect(latest).toHaveBeenCalledTimes(1);
  });

  it("offers nothing for an account the person may not see, never their own posts in its place", async () => {
    account("acc-brand", "alex", [row("BRAND1", 1000, "The brand's post")]);
    account("acc-sam", "sam", [row("SAM1", 2000, "Sam's own post")]);
    expect(await suggestOwnPosts(as("sam"), "", "acc-brand")).toEqual([]);
    expect((await suggestOwnPosts(as("sam"), "")).map((h) => h.shortcode)).toEqual(["SAM1"]);
  });
});
