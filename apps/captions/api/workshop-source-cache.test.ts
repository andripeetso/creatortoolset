import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { AuthVars } from "./auth";

const dir = mkdtempSync(path.join(tmpdir(), "workshop-source-cache-"));
process.env.DATA_DIR = dir;
delete process.env.APP_SECRET;

const { devicesApp } = await import("./devices");
const { pairDevice, touchDevice } = await import("./lib/devices");
const { packFor, wellFormed } = await import("./lib/mac-claude");
const {
  SOURCE_CACHE_MIN_BYTES,
  canUseSourceCache,
  deviceSupportsSourceCache,
  encodeSourceForMac,
  encodeSourcesForMac,
  lookupWorkshopSourceBlob,
  noteDeviceBlobSupport,
  putWorkshopSourceBlob,
  resetWorkshopSourceCache,
  sourceContentSha256,
  trimWorkshopSourceCache,
  workshopSourceCacheStats,
} = await import("./workshop-source-cache");

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const app = new Hono<{ Variables: AuthVars }>();
app.use(async (c, next) => {
  c.set("user", { username: "tinyacrobatics", role: "admin" } as never);
  return next();
});
app.route("/api/devices", devicesApp);

const largeText = (label: string) => `${label}\n${"Tiny Acrobatics coaching notes. ".repeat(60)}`;

beforeEach(() => {
  resetWorkshopSourceCache();
});

describe("workshop source cache", () => {
  it("falls back to inline text for older Macs and small sources", () => {
    const older = pairDevice("tinyacrobatics", "Older Mac").device;
    touchDevice(older.id);
    const big = largeText("chapter-1");
    expect(deviceSupportsSourceCache(older.id)).toBe(false);
    expect(encodeSourceForMac(big, { owner: "tinyacrobatics", deviceId: older.id })).toBe(big);

    noteDeviceBlobSupport(older.id, false);
    expect(encodeSourceForMac(big, { owner: "tinyacrobatics", deviceId: older.id })).toBe(big);

    const modern = pairDevice("tinyacrobatics", "Modern Mac").device;
    noteDeviceBlobSupport(modern.id, true);
    const tiny = "short note";
    expect(Buffer.byteLength(tiny, "utf8")).toBeLessThan(SOURCE_CACHE_MIN_BYTES);
    expect(encodeSourceForMac(tiny, { owner: "tinyacrobatics", deviceId: modern.id, fixed: true })).toBe(tiny);
  });

  it("avoids sending hashes when an older online fallback Mac for the same owner lacks blob support", () => {
    const owner = "mixed-fleet-owner";
    const modern = pairDevice(owner, "Studio M4").device;
    const older = pairDevice(owner, "Old Intel Mac").device;
    touchDevice(modern.id);
    touchDevice(older.id);
    noteDeviceBlobSupport(modern.id, true);
    // older never advertised blobs: true

    expect(canUseSourceCache(owner, modern.id, false)).toBe(false);
    expect(canUseSourceCache(owner, modern.id, true)).toBe(true);

    // Once the older Mac also advertises blobs: true, non-fixed calls use hashes too
    noteDeviceBlobSupport(older.id, true);
    expect(canUseSourceCache(owner, modern.id, false)).toBe(true);
  });

  it("negotiates blob capability via /relay/wait, hashes well-formed UTF-8, and serves authorized /relay/blob/:sha fetches", async () => {
    const owner = "cache-user";
    const paired = pairDevice(owner, "Tiny Acrobatics Mac");
    const other = pairDevice("someone-else", "Other Mac");

    // Simulate modern Mac advertising { blobs: true } on /relay/wait (aborted immediately so long-poll doesn't wait 25s)
    const ac = new AbortController();
    ac.abort();
    await app.request("/api/devices/relay/wait", {
      method: "POST",
      headers: { authorization: `Bearer ${paired.token}`, "content-type": "application/json" },
      body: JSON.stringify({ blobs: true }),
      signal: ac.signal,
    });
    expect(deviceSupportsSourceCache(paired.device.id)).toBe(true);

    // Include a lone UTF-16 surrogate to verify digest parity with wellFormed() + Mac's sha256Hex()
    const book = `${largeText("handbook")}\uD83D end`;
    const encoded = encodeSourcesForMac(
      { "context/handbook.md": book, "context/tiny.md": "brief" },
      { owner, deviceId: paired.device.id, fixed: true },
    );
    const ref = encoded["context/handbook.md"]!;
    expect(ref).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(encoded["context/tiny.md"]).toBe("brief");

    const sha = ref.slice("sha256:".length);
    const expectedClean = wellFormed(book);
    expect(sha).toBe(createHash("sha256").update(expectedClean, "utf8").digest("hex"));

    // Authorized Mac fetches via POST /relay/blob/:sha (same method Relay.swift uses)
    const hit = await app.request(`/api/devices/relay/blob/${sha}`, {
      method: "POST",
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(hit.status).toBe(200);
    const payload = (await hit.json()) as { text: string };
    expect(payload.text).toBe(expectedClean);
    expect(createHash("sha256").update(payload.text, "utf8").digest("hex")).toBe(sha);

    // Unrelated user's Mac cannot fetch another owner's cached source
    const denied = await app.request(`/api/devices/relay/blob/${sha}`, {
      method: "POST",
      headers: { authorization: `Bearer ${other.token}` },
    });
    expect(denied.status).toBe(404);

    // Unknown hash falls through cleanly to relayRoutes and returns 404
    const miss = await app.request(`/api/devices/relay/blob/${"0".repeat(64)}`, {
      method: "POST",
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(miss.status).toBe(404);

    // Verify packFor leaves our 71-char sha256:<hex> reference intact when relaying to the Mac
    const packed = packFor(
      {
        id: "req-1",
        device: paired.device.id,
        system: "sys",
        user: "usr",
        files: { "context/handbook.md": ref },
      } as never,
      true,
    );
    expect(packed.files?.["context/handbook.md"]).toBe(ref);
  });

  it("evicts least-recently-used RAM entries within bounds and falls back to verified disk files", async () => {
    const owner = "lru-user";
    const dev = pairDevice(owner, "Mac Studio").device;
    const fileA = path.join(dir, "source-a.txt");
    const textA = largeText("source-A");
    const textB = largeText("source-B");
    const textC = largeText("source-C");
    writeFileSync(fileA, textA, "utf-8");

    const shaA = putWorkshopSourceBlob(textA, { owner, deviceId: dev.id, filePath: fileA }, { maxEntries: 2 });
    const shaB = putWorkshopSourceBlob(textB, { owner, deviceId: dev.id }, { maxEntries: 2 });
    expect(workshopSourceCacheStats().entries).toBe(2);

    // Touch B so A is LRU, then insert C (evicts A from RAM, keeps diskRef for A)
    expect(await lookupWorkshopSourceBlob(dev, shaB)).toBe(textB);
    const shaC = putWorkshopSourceBlob(textC, { owner, deviceId: dev.id }, { maxEntries: 2 });
    expect(workshopSourceCacheStats().entries).toBe(2);
    expect(await lookupWorkshopSourceBlob(dev, shaC)).toBe(textC);

    // A was evicted from RAM but still resolves from verified disk file
    expect(await lookupWorkshopSourceBlob(dev, shaA)).toBe(sourceContentSha256(textA).clean);

    // Mutating the file on disk invalidates the disk fallback (hash mismatch -> null)
    writeFileSync(fileA, `${textA}\nedited`, "utf-8");
    expect(await lookupWorkshopSourceBlob(dev, shaA)).toBeNull();

    // Byte-bounded trimming works deterministically
    const evicted = trimWorkshopSourceCache(256, 10);
    expect(evicted).toBe(2);
    expect(workshopSourceCacheStats().entries).toBe(0);
    expect(workshopSourceCacheStats().bytes).toBe(0);
  });
});
