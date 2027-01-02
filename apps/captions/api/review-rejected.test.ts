import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";

const dataDir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "review-rejected-"));
process.env.DATA_DIR = dataDir;
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

const { rejectedBefore, purgeTrash } = await import("./review");
const { upsertReviewIndex } = await import("./review-index");
type Meta = Parameters<typeof rejectedBefore>[0];
const video = (approval: Partial<Meta["approval"]>, updatedAt: number) => ({ approval, updatedAt, versions: [{ n: 1, createdAt: 1 }, { n: 2, createdAt: 2 }] }) as Meta;
const DAY = 86_400_000;

it("a video goes to the trash only when still Rejected and untouched since the cutoff", () => {
  const before = 1000;
  expect(rejectedBefore(video({ status: "rejected", at: 10, of: 1 }, 20), before)).toBe(false); // another cut
  expect(rejectedBefore(video({ status: "rejected", at: 10 }, 20), before)).toBe(true);
  expect(rejectedBefore(video({ status: "rejected", at: 10 }, 2000), before)).toBe(false); // changed since
  expect(rejectedBefore(video({ status: "rejected", at: 2000 }, 2000), before)).toBe(false); // rejected recently
  expect(rejectedBefore(video({ status: "rejected" }, 20), before)).toBe(false); // no rejection time: kept
  expect(rejectedBefore(video({ status: "approved", at: 10 }, 20), before)).toBe(false);
});

it("the sweep moves only videos Rejected 30+ days ago with no change or comment since", async () => {
  const old = Date.now() - 40 * DAY;
  const put = (rejectedAt: number, commented?: number) => {
    const id = randomUUID();
    const dir = path.join(dataDir, "review", id);
    mkdirSync(dir, { recursive: true });
    const meta = { id, owner: "tinyacrobatics", name: `${id}.mp4`, versions: [{ n: 1, createdAt: old }], createdAt: old, updatedAt: rejectedAt, approval: { status: "rejected", by: "x", at: rejectedAt } };
    writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta));
    upsertReviewIndex(meta); // as Review's own writes do
    if (commented) {
      writeFileSync(path.join(dir, "comments.json"), "[]");
      utimesSync(path.join(dir, "comments.json"), commented / 1000, commented / 1000);
    }
    return id;
  };
  const stale = put(old);
  const recent = put(Date.now() - DAY);
  const discussed = put(old, Date.now() - DAY);

  await purgeTrash();

  const inTrash = (id: string) => existsSync(path.join(dataDir, "review", "trash", id, "meta.json"));
  expect(inTrash(stale)).toBe(true);
  expect(inTrash(recent)).toBe(false);
  expect(inTrash(discussed)).toBe(false);
});
