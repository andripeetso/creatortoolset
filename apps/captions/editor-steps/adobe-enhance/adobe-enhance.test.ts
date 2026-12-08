import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";

// The plug-in inside the whole app, Chrome never started: its Settings routes, the engine on the Audio Enhancer
// (offered, refused, preferred) and the Audio Enhancer's setup row. Needs the plug-in in the app's registries, which
// `pnpm check` (or `node scripts/plugins.mjs`) writes from the plugins/ folder.
const dataDir = mkdtempSync(path.join(process.env.CT_SCRATCH_DIR ?? tmpdir(), "adobe-plugin-"));
process.env.DATA_DIR = dataDir;
process.env.APP_SECRET = "adobe-plugin-secret";
process.env.NVIDIA_API_KEY = "";
process.env.ELEVENLABS_API_KEY = "";
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

const { createUser } = await import("../../api/users");
const { serverPlugins } = await import("../../api/plugins.gen");
const { needsLine, readiness } = await import("../../contracts/tools");
const app = (await import("../../api/boot")).default;
type Setup = import("../../contracts/tools").SetupView;

async function login(username: string, password: string) {
  const res = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  return { cookie: res.headers.get("set-cookie")!.split(";")[0]! };
}
const admin = await login("admin", "adobe-plugin-secret");
createUser("member", "password1", { role: "user" });
const member = await login("member", "password1");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const get = async (p: string, h = admin): Promise<any> => (await app.request(p, { headers: h })).json();
const post = (p: string, h: Record<string, string> = admin) => app.request(p, { method: "POST", headers: h });
const files = path.join(dataDir, "plugins", "adobe-enhance", "admin");
const setupLine = async (h = admin) => {
  const v = (await get("/api/setup", h)) as Setup;
  const r = readiness("enhance", v.have);
  return r.ready ? "ready" : needsLine(r.missing);
};

afterEach(() => {
  delete process.env.ADOBE_ENHANCE_CHROME;
  delete process.env.CT_MODE;
  rmSync(files, { recursive: true, force: true });
});
// a file that exists stands in for Chrome: nothing here starts it
const chrome = () => (process.env.ADOBE_ENHANCE_CHROME = process.execPath);
const signIn = () => {
  mkdirSync(files, { recursive: true });
  writeFileSync(path.join(files, "signed-in"), "now");
};

describe("Adobe Enhance Speech", () => {
  it("is in the app this test runs in, with its name and line", async () => {
    expect(serverPlugins.find((p) => p.id === "adobe-enhance"), "run `node scripts/plugins.mjs` with this folder in plugins/").toBeTruthy();
    const { plugins } = await get("/api/plugins");
    expect(plugins).toContainEqual(
      expect.objectContaining({
        id: "adobe-enhance",
        name: "Adobe Enhance Speech",
        about: "Adobe's Enhance Speech in the Audio Enhancer, with your own Adobe account.",
        adds: [{ text: "Audio Enhancer setup: an Adobe sign-in", to: "/settings/tools" }],
      }),
    );
  });

  it("without Google Chrome: says so, offers no sign-in, and the Audio Enhancer row names both ways", async () => {
    process.env.ADOBE_ENHANCE_CHROME = "";
    expect(await get("/api/x/adobe-enhance")).toEqual({ chrome: false, signedIn: false, signingIn: false, off: null, error: null });
    expect((await post("/api/x/adobe-enhance/signin")).status).toBe(409);
    const a = await get("/api/enhance/availability");
    expect(a).toMatchObject({ adobespeech: false, default: "nvidia" });
    expect(a.why.adobespeech).toBe("Needs Google Chrome");
    expect(await setupLine()).toBe("Needs an API key or an Adobe sign-in");
  });

  it("with Chrome and not signed in: the engine waits for the sign-in; a sign-in through the Mac's tunnel is refused", async () => {
    chrome();
    expect(await get("/api/x/adobe-enhance")).toMatchObject({ chrome: true, signedIn: false });
    expect((await get("/api/enhance/availability")).why.adobespeech).toBe("Needs an Adobe sign-in");
    expect((await post("/api/x/adobe-enhance/signin", { ...admin, "cf-ray": "x" })).status).toBe(403);
    expect(await setupLine()).toBe("Needs an API key or an Adobe sign-in");
  });

  it("signed in: the Audio Enhancer is set up and a new file starts on Adobe", async () => {
    chrome();
    signIn();
    expect(await get("/api/x/adobe-enhance")).toMatchObject({ chrome: true, signedIn: true, off: null });
    expect(await get("/api/enhance/availability")).toMatchObject({ adobespeech: true, default: "adobespeech" });
    expect((await get("/api/setup")).have).toContain("plugin:adobe-enhance/enhance");
    expect((await get("/api/setup")).ways).toEqual([{ tool: "enhance", what: "An Adobe sign-in", have: "plugin:adobe-enhance/enhance", settings: "adobe-enhance" }]);
    expect(await setupLine()).toBe("ready");
  });

  it("held off by Adobe until a time: the card says why until then, the setup stays done, the other engines stay", async () => {
    chrome();
    signIn();
    writeFileSync(path.join(files, "off.json"), JSON.stringify({ reason: "Today's Adobe time is used up, back at 14:30", until: Date.now() + 60_000 }));
    const a = await get("/api/enhance/availability");
    expect(a).toMatchObject({ adobespeech: false, default: "nvidia" });
    expect(a.why.adobespeech).toBe("Today's Adobe time is used up, back at 14:30");
    expect((await get("/api/x/adobe-enhance")).off).toBe("Today's Adobe time is used up, back at 14:30");
    expect(await setupLine()).toBe("ready");
    // the time passed: offered again
    writeFileSync(path.join(files, "off.json"), JSON.stringify({ reason: "x", until: Date.now() - 1 }));
    expect(await get("/api/enhance/availability")).toMatchObject({ adobespeech: true });
  });

  it("Sign out forgets the profile", async () => {
    chrome();
    signIn();
    mkdirSync(path.join(files, "chrome-profile", "Default"), { recursive: true });
    expect(await (await post("/api/x/adobe-enhance/signout")).json()).toMatchObject({ signedIn: false });
    expect(existsSync(path.join(files, "chrome-profile"))).toBe(false);
    expect(existsSync(path.join(files, "signed-in"))).toBe(false);
  });

  it("is the Mac owner's only: a member and a hosted server get neither the routes nor the engine", async () => {
    chrome();
    expect((await app.request("/api/x/adobe-enhance", { headers: member })).status).toBe(403);
    expect((await post("/api/x/adobe-enhance/signin", member)).status).toBe(403);
    expect((await get("/api/enhance/availability", member)).why.adobespeech).toBe("Only this Mac's owner can use it");
    signIn();
    process.env.CT_MODE = "hosted";
    expect((await app.request("/api/x/adobe-enhance", { headers: admin })).status).toBe(403);
    expect((await get("/api/enhance/availability")).adobespeech).toBe(false);
  });

  it("serializes same-account Chrome runs while running distinct accounts concurrently up to the pool cap", async () => {
    const { adobeChromeConcurrency, chromePool, createAccountChromePool, signOut } = await import("./engine");
    expect(adobeChromeConcurrency(undefined)).toBe(2);
    expect(adobeChromeConcurrency("0")).toBe(2);
    expect(adobeChromeConcurrency("4")).toBe(4);
    expect(adobeChromeConcurrency("99")).toBe(8);

    const pool = createAccountChromePool(2);
    const events: string[] = [];
    let peak = 0;
    const defer = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => (resolve = r));
      return { promise, resolve };
    };
    const gateA1 = defer();
    const gateB1 = defer();
    const gateC1 = defer();

    const a1 = pool.run("alice", async () => {
      events.push("alice:1:start");
      peak = Math.max(peak, pool.activeCount);
      await gateA1.promise;
      events.push("alice:1:end");
    });
    // Same account must wait for alice:1 even though a second pool slot is free.
    const a2 = pool.run("alice", async () => {
      events.push("alice:2:start");
      peak = Math.max(peak, pool.activeCount);
      events.push("alice:2:end");
    });
    // Distinct account uses the second pool slot concurrently with alice:1.
    const b1 = pool.run("bob", async () => {
      events.push("bob:1:start");
      peak = Math.max(peak, pool.activeCount);
      await gateB1.promise;
      events.push("bob:1:end");
    });
    // Third distinct account queues until one of the 2 pool slots frees up.
    const c1 = pool.run("carol", async () => {
      events.push("carol:1:start");
      peak = Math.max(peak, pool.activeCount);
      await gateC1.promise;
      events.push("carol:1:end");
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(events).toEqual(["alice:1:start", "bob:1:start"]);
    expect(pool.isActive("alice")).toBe(true);
    expect(pool.isActive("bob")).toBe(true);
    // Queued carol is already tracked as active so signOut cannot delete her profile before she acquires a slot.
    expect(pool.isActive("carol")).toBe(true);
    expect(pool.isActive("dave")).toBe(false);
    expect(pool.activeCount).toBe(2);

    // Releasing bob frees a slot for carol while alice:2 stays serialized behind alice:1.
    gateB1.resolve();
    await b1;
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toEqual(["alice:1:start", "bob:1:start", "bob:1:end", "carol:1:start"]);
    expect(pool.activeCount).toBe(2);

    // Releasing alice:1 lets alice:2 wait for a slot; releasing carol lets alice:2 finish.
    gateA1.resolve();
    await a1;
    gateC1.resolve();
    await Promise.all([a2, c1]);
    expect(peak).toBe(2);
    expect(pool.activeCount).toBe(0);
    expect(pool.isActive("carol")).toBe(false);
    expect(events.indexOf("alice:1:end")).toBeLessThan(events.indexOf("alice:2:start"));

    // Errors on one account do not wedge subsequent runs on that account.
    await expect(pool.run("alice", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(await pool.run("alice", async () => "ok")).toBe("ok");

    // Per-account signOut blocks both running and queued accounts without touching their profiles, while idle accounts succeed.
    const hold1 = defer();
    const hold2 = defer();
    const holdQueued = defer();
    const queuedDir = path.join(dataDir, "plugins", "adobe-enhance", "queued-user");
    mkdirSync(path.join(queuedDir, "chrome-profile"), { recursive: true });
    writeFileSync(path.join(queuedDir, "signed-in"), "now");
    const run1 = chromePool.run("admin", async () => {
      await hold1.promise;
    });
    const run2 = chromePool.run("other-active", async () => {
      await hold2.promise;
    });
    const runQueued = chromePool.run("queued-user", async () => {
      await holdQueued.promise;
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(signOut("admin")).toBe("Adobe is open in Chrome now. Try again when it is done.");
    expect(signOut("queued-user")).toBe("Adobe is open in Chrome now. Try again when it is done.");
    expect(existsSync(path.join(queuedDir, "chrome-profile"))).toBe(true);
    expect(signOut("member")).toBeNull();
    hold1.resolve();
    hold2.resolve();
    holdQueued.resolve();
    await Promise.all([run1, run2, runQueued]);
    expect(signOut("queued-user")).toBeNull();
    expect(existsSync(path.join(queuedDir, "chrome-profile"))).toBe(false);
  });

  it("clears accountChains synchronously before run() settles so immediate signOut succeeds after resolve or reject", async () => {
    const { chromePool, signOut } = await import("./engine");

    // 1. After resolve, zero extra microtask padding
    const okUser = "immediate-ok";
    const okDir = path.join(dataDir, "plugins", "adobe-enhance", okUser);
    mkdirSync(path.join(okDir, "chrome-profile"), { recursive: true });
    writeFileSync(path.join(okDir, "signed-in"), "now");
    await chromePool.run(okUser, async () => "done");
    expect(chromePool.isActive(okUser)).toBe(false);
    expect(signOut(okUser)).toBeNull();
    expect(existsSync(path.join(okDir, "chrome-profile"))).toBe(false);

    // 2. After reject, zero extra microtask padding
    const failUser = "immediate-fail";
    const failDir = path.join(dataDir, "plugins", "adobe-enhance", failUser);
    mkdirSync(path.join(failDir, "chrome-profile"), { recursive: true });
    writeFileSync(path.join(failDir, "signed-in"), "now");
    let caught: unknown;
    try {
      await chromePool.run(failUser, async () => {
        throw new Error("adobe boom");
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(chromePool.isActive(failUser)).toBe(false);
    expect(signOut(failUser)).toBeNull();
    expect(existsSync(path.join(failDir, "chrome-profile"))).toBe(false);
  });
});
