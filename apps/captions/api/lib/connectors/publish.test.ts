import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { publishReel, UnconfirmedPost, type ReelJob } from "./publish";

const session = "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=test";
const job: ReelJob = {
  account: { platform: "youtube", platformId: "UC1", handle: "tiny", token: "grant" },
  caption: "A roll",
  file: async () => fileURLToPath(import.meta.url),
  posting: vi.fn(),
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("never uploads with a mismatched channel or to a foreign session URL", async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ items: [{ id: "other" }] }))
    .mockResolvedValueOnce(Response.json({ items: [{ id: "UC1" }] }))
    .mockResolvedValueOnce(new Response(null, { headers: { location: "https://example.test/upload" } }));
  vi.stubGlobal("fetch", fetch);
  await expect(publishReel(job)).rejects.toThrow(/verify/);
  await expect(publishReel(job)).rejects.toThrow(/upload address/);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(job.posting).not.toHaveBeenCalled();
});

it.each([
  [() => Response.json({ id: "v", status: { privacyStatus: "private" } }), UnconfirmedPost],
  [() => new Response(null, { status: 502 }), UnconfirmedPost],
  [() => { throw new Error("Lost reply"); }, UnconfirmedPost],
  [() => new Response(null, { status: 403 }), /allow publishing/],
] as const)("does not report a public Short or repeat an upload after an inconclusive or refused response %#", async (reply, error) => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ items: [{ id: "UC1" }] }))
    .mockResolvedValueOnce(new Response(null, { headers: { location: session } }))
    .mockImplementationOnce(async () => reply());
  vi.stubGlobal("fetch", fetch);
  await expect(publishReel(job)).rejects.toThrow(error);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(job.posting).toHaveBeenCalledOnce();
});
