// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

// The designs list draws many cards: a font is fetched once for all of them, and the words measured without it are
// forgotten once when it arrives (not once for every text of every card).
const forgetWords = vi.fn();
vi.mock("@/lib/design/layout", async (load) => ({ ...(await load<typeof import("@/lib/design/layout")>()), forgetWords }));
const { fontLoad } = await import("./DesignThumb");

it("asks for a font again after a fetch of it failed", async () => {
  const fetchFont = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue([]);
  Object.defineProperty(document, "fonts", { configurable: true, value: { load: fetchFont, check: () => false } });
  await expect(fontLoad('400 100px "Bebas Neue"')).rejects.toThrow("offline");
  await fontLoad('400 100px "Bebas Neue"');
  expect(fetchFont).toHaveBeenCalledTimes(2);
});
