import { Hono } from "hono";
import { hostname, networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { routeAddress, type AuthVars } from "./auth";
import { computerKey } from "./connect/keys";
import { connectState } from "./connect/state";
import { hasTeam, hostedPlatform, serverKind } from "./lib/env";
import { accountTicketHost } from "./sign-in";
import type { ServerDescriptor, ServerEndpoint } from "./lib/clients";

/** Who this server is, for a phone to check before it sends a code or a token. Public: it holds nothing secret. */
export function descriptor(): ServerDescriptor {
  let label = hostname().replace(/\.local$/, "");
  let publicUrl: string | undefined;
  const rawOrigin = process.env.PUBLIC_ORIGIN?.trim();
  if (rawOrigin) {
    try {
      const parsed = new URL(rawOrigin);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        publicUrl = parsed.origin;
        if (hasTeam()) label = parsed.hostname;
      }
    } catch { /* not a URL: the machine's name */ }
  }
  return {
    serverId: computerKey().id,
    label,
    kind: serverKind(),
    platform: hostedPlatform() ? "hosted" : process.platform === "darwin" ? "mac" : "linux",
    version: process.env.CT_VERSION ?? "",
    protocol: 1,
    capabilities: { pairing: true, dpop: true, connect: !!connectState(), account: !!accountTicketHost() },
    ...(publicUrl ? { publicUrl } : {}),
  };
}

export const descriptorApp = new Hono();
descriptorApp.get("/.well-known/creator-toolset/server", (c) => {
  c.header("Cache-Control", "no-store");
  return c.json(descriptor());
});

/**
 * The iPhone app that opens this server's pairing links (`https://host/#token=…`) straight from the Camera: Apple reads
 * this file to let the app claim them. IOS_APP_IDS (comma-separated `<team id>.<bundle id>`) names a build of your own;
 * the default is the public Creator Toolset app.
 */
export const IOS_APP_IDS = "8DB5KKMAS3.com.creatortoolset.ios";
descriptorApp.get("/.well-known/apple-app-site-association", (c) => {
  const appIDs = (process.env.IOS_APP_IDS || IOS_APP_IDS).split(",").map((s) => s.trim()).filter(Boolean);
  c.header("Cache-Control", "public, max-age=3600");
  return c.json({ applinks: { details: [{ appIDs, components: [{ "/": "/", "#": "token=*", comment: "pairing link" }] }] } });
});

/** HOST unset, 0.0.0.0 or ::: the server listens on every interface, so other machines can reach it. */
export const listensEverywhere = (host = process.env.HOST) => !host || host === "0.0.0.0" || host === "::";

const v4 = (a: string) => a.replace(/^::ffff:(?=\d+\.)/i, "");
const TAILNET = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./; // 100.64.0.0/10

/**
 * Picks this machine's tailnet IPv4 address from network interfaces: honors `CT_TAILNET_INTERFACE` when set so
 * multi-overlay hosts can disambiguate explicitly, otherwise prefers tunnel interfaces (`utun*`, `tun*`, `wg*`)
 * before falling back to any non-internal `100.64.0.0/10` interface.
 */
export function tailnetAddress(opts?: {
  interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>;
  preferredInterface?: string;
}): string | null {
  const ifaces = opts?.interfaces ?? networkInterfaces();
  const preferred = (opts?.preferredInterface ?? process.env.CT_TAILNET_INTERFACE ?? "").trim();
  const candidates: { name: string; address: string }[] = [];
  for (const [name, list] of Object.entries(ifaces)) {
    for (const a of list ?? []) {
      if (a && a.family === "IPv4" && !a.internal && TAILNET.test(a.address)) {
        candidates.push({ name, address: a.address });
      }
    }
  }
  if (preferred) {
    return candidates.find((c) => c.name === preferred)?.address ?? null;
  }
  return (
    candidates.find((c) => /^(?:u?tun|wg)\d+$/i.test(c.name))?.address ??
    candidates[0]?.address ??
    null
  );
}

/**
 * The addresses other machines can reach this server on: the default route's (LAN) and a tailnet one. Never loopback,
 * and none in hosted mode or on a Server with a public address: there it sits behind a reverse proxy or inside a
 * container, so its own interface addresses reach nobody (or only over a tailnet the phone may not have on).
 */
export async function endpoints(port: string): Promise<ServerEndpoint[]> {
  if (hostedPlatform() || (hasTeam() && !!(process.env.PUBLIC_ORIGIN?.trim() || process.env.DOMAIN?.trim())) || !listensEverywhere()) return [];
  const out: ServerEndpoint[] = [];
  const lan = await routeAddress();
  if (lan && isLan(lan)) out.push({ kind: "lan", httpBaseUrl: `http://${lan}:${port}` });
  const tail = tailnetAddress();
  if (tail) out.push({ kind: "tailnet", httpBaseUrl: `http://${tail}:${port}` });
  return out;
}

/**
 * The default route's address is a LAN one: private or link-local, never loopback, a tailnet's or a public address (a
 * rented box's route address is the internet's, and no network of the person's reaches the server there).
 */
export const isLan = (address: string): boolean => allowedPeer(address) && !/^127\./.test(address) && address !== "::1" && !TAILNET.test(address);

export const endpointsApp = new Hono<{ Variables: AuthVars }>();
endpointsApp.get("/endpoints", async (c) => c.json(await endpoints(process.env.PORT || "3000")));

/**
 * When the server listens on every interface: a peer that may connect. Loopback, private (RFC 1918, fc00::/7),
 * link-local and 100.64.0.0/10. Anything else is the internet reaching a computer that meant to serve its own network.
 */
export function allowedPeer(address: string | undefined): boolean {
  if (!address) return false;
  const a = v4(address.toLowerCase().replace(/%.*$/, ""));
  if (a.includes(":")) return a === "::1" || /^f[cd][0-9a-f]{2}:/.test(a) || /^fe[89ab][0-9a-f]:/.test(a);
  return /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(a) || TAILNET.test(a);
}
