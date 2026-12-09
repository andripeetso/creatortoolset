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
  openSourcePin,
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

  it("authorizes shared workspace pool failover Macs, blocks mixed-capability pools, and expands hashes for non-blob targets", async () => {
    const { setDeviceScope } = await import("./lib/devices");
    const { addMember, createWorkspace } = await import("./lib/workspaces");
    const { prepareWorkshopFilesForMac } = await import("./workshop-source-cache");

    const wsTiny = createWorkspace("tiny-lead", "Tiny Acrobatics Studio", { id: "ws-tiny-pool" });
    addMember(wsTiny, "tiny-writer");
    const wsOther = createWorkspace("other-lead", "Other Studio", { id: "ws-other-pool" });
    void wsOther;

    const primary = pairDevice("tiny-writer", "Tiny Writer Mac");
    const sharedFailover = pairDevice("tiny-lead", "Tiny Shared Pool Mac");
    const outsider = pairDevice("other-lead", "Other Workspace Mac");
    setDeviceScope(sharedFailover.device.id, "workspace", [wsTiny.id]);
    setDeviceScope(outsider.device.id, "workspace", ["ws-other-pool"]);

    touchDevice(primary.device.id);
    touchDevice(sharedFailover.device.id);
    touchDevice(outsider.device.id);
    noteDeviceBlobSupport(primary.device.id, true);
    noteDeviceBlobSupport(outsider.device.id, true);
    // sharedFailover has NOT advertised blobs: true yet -> mixed workspace pool must stay inline when !fixed
    expect(
      canUseSourceCache("tiny-writer", primary.device.id, false, {
        workspaceId: wsTiny.id,
        candidateDeviceIds: [primary.device.id, sharedFailover.device.id],
      }),
    ).toBe(false);

    const script = largeText("Tiny Acrobatics aerial sequence");
    expect(
      encodeSourceForMac(script, {
        owner: "tiny-writer",
        deviceId: primary.device.id,
        fixed: false,
        workspaceId: wsTiny.id,
        candidateDeviceIds: [primary.device.id, sharedFailover.device.id],
      }),
    ).toBe(wellFormed(script));

    // Once sharedFailover advertises blobs: true, the shared workspace pool uses sha256:<hex> references
    noteDeviceBlobSupport(sharedFailover.device.id, true);
    const encoded = encodeSourcesForMac(
      { "context/routine.md": script },
      {
        owner: "tiny-writer",
        deviceId: primary.device.id,
        fixed: false,
        workspaceId: wsTiny.id,
        candidateDeviceIds: [primary.device.id, sharedFailover.device.id],
      },
    );
    const ref = encoded["context/routine.md"]!;
    expect(ref).toMatch(/^sha256:[0-9a-f]{64}$/);
    const sha = ref.slice("sha256:".length);

    // Failover Mac owned by tiny-lead in the same workspace fetches /relay/blob/:sha with HTTP 200
    const failoverHit = await app.request(`/api/devices/relay/blob/${sha}`, {
      method: "POST",
      headers: { authorization: `Bearer ${sharedFailover.token}` },
    });
    expect(failoverHit.status).toBe(200);
    expect(((await failoverHit.json()) as { text: string }).text).toBe(wellFormed(script));

    // Another workspace's Mac gets HTTP 404 (cross-workspace isolation preserved)
    const crossWsDenied = await app.request(`/api/devices/relay/blob/${sha}`, {
      method: "POST",
      headers: { authorization: `Bearer ${outsider.token}` },
    });
    expect(crossWsDenied.status).toBe(404);

    // If a late-joining failover Mac lacks blob support, prepareWorkshopFilesForMac resolves sha256:<hex> back to inline text
    const lateLegacy = pairDevice("tiny-lead", "Tiny Legacy Failover").device;
    setDeviceScope(lateLegacy.id, "workspace", [wsTiny.id]);
    touchDevice(lateLegacy.id);
    const resolvedForLegacy = await prepareWorkshopFilesForMac(encoded, lateLegacy.id, {
      actor: "tiny-writer",
    });
    expect(resolvedForLegacy?.["context/routine.md"]).toBe(wellFormed(script));
  });

  it("fails the dispatch instead of sending a sha256 pointer to a Mac that cannot fetch it once the text is evicted", async () => {
    const { prepareWorkshopFilesForMac } = await import("./workshop-source-cache");
    const modern = pairDevice("tinyacrobatics", "Modern Mac").device;
    const legacy = pairDevice("tinyacrobatics", "Legacy Mac").device;
    touchDevice(modern.id);
    touchDevice(legacy.id);
    noteDeviceBlobSupport(modern.id, true);

    const text = largeText("chapter-evicted");
    const encoded = encodeSourcesForMac(
      { "sources/chapter.md": text },
      { owner: "tinyacrobatics", deviceId: modern.id, fixed: true },
    );
    expect(encoded["sources/chapter.md"]).toMatch(/^sha256:[0-9a-f]{64}$/);

    // the LRU drops it before the turn reaches the legacy failover Mac (no disk file behind it)
    trimWorkshopSourceCache(0, 0);
    await expect(
      prepareWorkshopFilesForMac(encoded, legacy.id, { actor: "tinyacrobatics" }),
    ).rejects.toThrow(/no longer available/);
  });

  it("keeps a pinned turn's sources for a failover Mac after the shared LRU evicts them, and releases them with the turn", async () => {
    const { prepareWorkshopFilesForMac } = await import("./workshop-source-cache");
    const modernPair = pairDevice("tinyacrobatics", "Modern Mac");
    const modern = modernPair.device;
    const legacy = pairDevice("tinyacrobatics", "Legacy Mac").device;
    touchDevice(modern.id);
    touchDevice(legacy.id);
    noteDeviceBlobSupport(modern.id, true);

    const text = largeText("chapter-pinned");
    const pin = openSourcePin();
    const encoded = encodeSourcesForMac(
      { "sources/chapter.md": text },
      { owner: "tinyacrobatics", deviceId: modern.id, fixed: true, pin },
    );
    const sha = encoded["sources/chapter.md"]!.slice("sha256:".length);
    trimWorkshopSourceCache(0, 0);

    // (1) the failover dispatch to a Mac without blob support gets the real text
    const inline = await prepareWorkshopFilesForMac(encoded, legacy.id, { actor: "tinyacrobatics" });
    expect(inline?.["sources/chapter.md"]).toBe(wellFormed(text));

    // (2) the blob fetch route serves the text while the turn is live
    const live = await app.request(`/api/devices/relay/blob/${sha}`, {
      method: "POST",
      headers: { authorization: `Bearer ${modernPair.token}` },
    });
    expect(live.status).toBe(200);
    expect(((await live.json()) as { text: string }).text).toBe(wellFormed(text));

    // (3) once the turn is released, its content is gone from both paths
    pin.release();
    trimWorkshopSourceCache(0, 0);
    const after = await app.request(`/api/devices/relay/blob/${sha}`, {
      method: "POST",
      headers: { authorization: `Bearer ${modernPair.token}` },
    });
    expect(after.status).toBe(404);
    await expect(prepareWorkshopFilesForMac(encoded, legacy.id, { actor: "tinyacrobatics" })).rejects.toThrow(/no longer available/);
  });
});
