import { describe, expect, it } from "vitest";
import { bodyOf } from "./body";

// a reply whose connection drops after its first bytes: headers said 200, the body never finishes

describe("bodyOf", () => {

  it("rejects a successful answer that is not JSON", async () => {
    await expect(bodyOf(new Response("<html>", { status: 200 }))).rejects.toThrow();
  });

  it("reads JSON, an empty body as {}, and an error page as {} so the caller says the status", async () => {
    expect(await bodyOf(new Response('{"items":[]}'))).toEqual({ items: [] });
    expect(await bodyOf(new Response(null, { status: 200 }))).toEqual({});
    expect(await bodyOf(new Response("<html>Bad gateway</html>", { status: 502 }))).toEqual({});
    expect(await bodyOf(new Response('{"error":"Not found"}', { status: 404 }))).toEqual({ error: "Not found" });
  });
});
