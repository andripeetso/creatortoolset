import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { inSlideOrder, removeWhenDone, storedZip } from "./deliveries";

describe("the freelancer's finals", () => {
  it("go in slide order by the number in the name, else by when they came in", () => {
    const f = (name: string, at: number) => ({ name, at });
    expect(inSlideOrder([f("10.mp4", 1), f("2.jpg", 2), f("cover.png", 0), f("slide-1.png", 3), f("notes.txt", 4)]).map((x) => x.name)).toEqual([
      "slide-1.png",
      "2.jpg",
      "10.mp4",
      "cover.png",
      "notes.txt",
    ]);
  });
});

describe("a zip's folder of copies", () => {
  const gone = async (dir: string) => {
    for (let i = 0; i < 100 && existsSync(dir); i++) await new Promise((r) => setTimeout(r, 20));
    return !existsSync(dir);
  };
  const copies = () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ws-copies-"));
    writeFileSync(path.join(dir, "0"), "slide");
    return dir;
  };

  it("is removed once the zip has streamed", async () => {
    const dir = copies();
    const zip = await storedZip([{ path: path.join(dir, "0"), name: "1.jpg" }]);
    removeWhenDone(zip.body, dir);
    for await (const _ of zip.body) void _;
    expect(await gone(dir)).toBe(true);
  });
});
