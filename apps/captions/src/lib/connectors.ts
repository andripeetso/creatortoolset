import type { ConnectedAccount, ConnectorsView, LoginKind, SocialPlatform } from "@contracts/connectors";
import { bodyOf } from "@/lib/body";

export * from "@contracts/connectors";

/** Client for Settings → Social accounts (api/connectors.ts). */
async function json<T>(r: Response): Promise<T> {
  const body = (await bodyOf(r)) as T & { error?: string };
  if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
  return body;
}
const send = (method: string, body?: unknown): RequestInit => ({ method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

export const getConnectors = (projectId?: string, all = false) =>
  fetch(`/api/connectors?${new URLSearchParams({ ...(projectId ? { projectId } : {}), ...(all ? { all: "1" } : { manage: "1" }) })}`).then((r) => json<ConnectorsView>(r));
/** Is this platform's sign-in on right now? Asked when the person presses Add (the server asks the sign-in service then, never before). */
export const loginOffered = (kind: LoginKind) => fetch(`/api/connectors/apps/${kind}`).then((r) => json<{ on: boolean }>(r)).then((r) => r.on);
/** A full-page trip to the platform's login and back to `back`. */
export const loginHref = (kind: LoginKind, opts: { projectId?: string; back?: string; platform?: SocialPlatform; reconnect?: string } = {}) =>
  `/api/connectors/login/${kind}?${new URLSearchParams({ ...(opts.projectId ? { projectId: opts.projectId } : {}), ...(opts.platform ? { platform: opts.platform } : {}), ...(opts.reconnect ? { reconnect: opts.reconnect } : {}), back: opts.back ?? "/settings/connectors" })}`;
/** Resolve the authenticated start here, before handing the provider's link to another browser. */
export const loginLink = (href: string) => fetch(href, send("POST")).then((r) => json<{ url: string }>(r)).then((r) => r.url);
/** Omit moveFrom for a new account. null explicitly assigns one with no workspace. */
type Choice = NonNullable<ConnectorsView["choose"]>;
const choiceHref = ({ id, projectId }: Choice) => `/api/connectors/choose?${new URLSearchParams({ choice: id, ...(projectId ? { projectId } : {}) })}`;
export const chooseAccount = (choice: Choice, key: string, moveFrom?: string | null) => fetch(choiceHref(choice), send("POST", { key, moveFrom })).then((r) => json<ConnectedAccount>(r));
export const dropChoice = (choice: Choice) => fetch(choiceHref(choice), send("DELETE")).then((r) => json<{ ok: true }>(r));
export const addHandle = (platform: SocialPlatform, handle: string, projectId?: string) =>
  fetch("/api/connectors/handles", send("POST", { platform, handle, projectId })).then((r) => json<ConnectedAccount>(r));
export const linkAccount = (key: string, projectId: string | null, moveFrom?: string | null) =>
  fetch(`/api/connectors/accounts/${encodeURIComponent(key)}`, send("PATCH", { projectId, moveFrom })).then((r) => json<ConnectedAccount>(r));
export const pullAccountNow = (key: string) => fetch(`/api/connectors/accounts/${encodeURIComponent(key)}/pull`, send("POST")).then((r) => json<ConnectedAccount>(r));
export const disconnectAccount = (key: string) => fetch(`/api/connectors/accounts/${encodeURIComponent(key)}`, send("DELETE")).then((r) => json<{ ok: true }>(r));
