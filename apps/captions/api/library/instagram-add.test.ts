import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

// Add from Instagram: each downloaded file goes to the library as a dropped file does, and its temporary copy is
// removed after, except while the save waits for a computer (that save still reads it). Any write-enabled signed-in
// account (including members and Cloud accounts) can connect via pasted session cookies.
const dir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "ig-add-"));
process.env.DATA_DIR = dir;
const used = vi.hoisted(() => ({ waiting: false, names: [] as string[], kept: [] as string[] }));
vi.mock("../lib/instagram/session", async (real) => ({
  ...(await real<typeof import("../lib/instagram/session")>()),
  readPost: async () => ({ username: "tinyacrobatics", code: "BA", files: [{ url: "https://cdn.test/v.mp4", kind: "video" }, { url: "https://cdn.test/p.jpg", kind: "picture" }] }),
}));
vi.mock("../assistant-files", () => ({
  keepFetched: async (_u: string, name: string) => {
    used.kept.push(name);
    return { id: name, name, mime: "video/mp4", size: 5 };
  },
  removeFile: async (_u: string, id: string) => void used.kept.splice(used.kept.indexOf(id), 1),
  useFile: async (_u: unknown, id: string) => {
    used.names.push(id);
    return used.waiting ? { to: "library", id: "save-1", name: id, href: "/library", note: "Waiting for your Mac", waiting: true } : { to: "library", id: "a1", name: id, href: "/library?asset=a1" };
  },
}));
const { instagramAddApp } = await import("./instagram-add");
const { parseCookiesInput } = await import("../lib/instagram/session");

const app = (role: string, viewOnly = false) =>
  new Hono<{ Variables: { user: { username: string; role: string; viewOnly?: boolean } } }>()
    .use(async (c, next) => (c.set("user", { username: `u-${role}`, role, ...(viewOnly ? { viewOnly } : {}) }), next()))
    .route("/", instagramAddApp as never);
const add = (role = "admin", viewOnly = false) =>
  app(role, viewOnly).request("/instagram/add", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ link: "https://www.instagram.com/p/BA/" }) });

afterEach(() => {
  vi.unstubAllGlobals();
  used.names = [];
  used.kept = [];
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("Add from Instagram", () => {
  it("adds each file of the post, named by handle, code and place, and removes the temporary copies", async () => {
    used.waiting = false;
    vi.stubGlobal("fetch", async () => new Response("bytes"));
    const r = await add();
    expect(r.status).toBe(200);
    expect(((await r.json()) as { added: unknown[] }).added).toHaveLength(2);
    expect(used.names).toEqual(["tinyacrobatics BA 1.mp4", "tinyacrobatics BA 2.jpg"]);
    expect(used.kept).toEqual([]);
  });

  it("keeps the temporary copy while the save waits for a computer", async () => {
    used.waiting = true;
    vi.stubGlobal("fetch", async () => new Response("bytes"));
    await add();
    expect(used.kept).toEqual(used.names);
  });

  it("allows members and pasted session cookies on any server, while refusing visitors and view-only sessions", async () => {
    vi.stubGlobal("fetch", async () => new Response("bytes"));
    expect((await add("user")).status).toBe(200);
    const login = await app("user").request("/instagram/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cookies: "sessionid=987654321%3AsecretToken%3A12; csrftoken=tok123" }),
    });
    expect(login.status).toBe(200);
    expect(await login.json()).toMatchObject({ signedIn: true, allowed: true });
    expect(parseCookiesInput("987654321%3AsecretToken%3A12")).toEqual({
      sessionid: "987654321%3AsecretToken%3A12",
      csrftoken: "ctsession",
      ds_user_id: "987654321",
    });
    expect((await add("visitor")).status).toBe(403);
    expect((await add("admin", true)).status).toBe(403);
  });
});
