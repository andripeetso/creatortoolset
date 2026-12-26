// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Piece } from "@contracts/library";
import { pieceSaveUrl, saveChecked } from "./library";

// A download is asked for before it is saved: a link with `download` would save the server's refusal as "zip.json".

const answer = (r: Response) => vi.stubGlobal("fetch", vi.fn(async () => r));
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const clicked = () => vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
afterEach(() => vi.restoreAllMocks());

describe("saveChecked", () => {
  it("says the server's refusal and saves nothing", async () => {
    const click = clicked();
    answer(json({ error: "Upload is off for this workspace." }, 409));
    expect(await saveChecked("/api/library/lib/pieces/p/zip")).toBe("Upload is off for this workspace.");
    expect(click).not.toHaveBeenCalled();
  });

  it("saves a zip, asked with ?check, and says what it leaves out", async () => {
    const click = clicked();
    answer(json({ files: 3, leftOut: 2, over: 1, zipPlan: "checked" }));
    expect(await saveChecked("/api/library/lib/zip?ids=a,b")).toBe("2 files left out: not on this server. 1 file left out: one zip holds no more");
    expect(vi.mocked(fetch).mock.calls[0]![0]).toBe("/api/library/lib/zip?ids=a,b&check=1");
    expect(click).toHaveBeenCalledOnce();
    expect((click.mock.instances[0] as unknown as HTMLAnchorElement).getAttribute("href")).toBe("/api/library/lib/zip?ids=a,b&zipPlan=checked");
  });

  it("saves a file whose first byte comes back, with nothing to say", async () => {
    const click = clicked();
    answer(new Response("x", { status: 206, headers: { "content-type": "video/mp4" } }));
    expect(await saveChecked("/api/library/media/v1/source")).toBeNull();
    expect(click).toHaveBeenCalledOnce();
  });
});

describe("pieceSaveUrl", () => {
  const piece = (versions: (string | null)[], label: string | null = null) => ({ id: "p", items: versions.map((versionId) => ({ versionId, label })) }) as unknown as Piece;
  it("one version is the file itself under its name in the piece, several (or an item from another source) the zip", () => {
    expect(pieceSaveUrl("lib", piece(["v1"]))).toBe("/api/library/media/v1/source");
    expect(pieceSaveUrl("lib", piece(["v1"], "Take A & B.mp4"))).toBe("/api/library/media/v1/source?name=Take%20A%20%26%20B.mp4");
    expect(pieceSaveUrl("lib", piece(["v1", "v2"]))).toBe("/api/library/lib/pieces/p/zip");
    expect(pieceSaveUrl("lib", piece([null]))).toBe("/api/library/lib/pieces/p/zip");
  });
});
