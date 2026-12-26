import { announce } from "../sync";
import { linkedPageForPublishing } from "./platforms";
import { findAccount, publishingPermission, readConnectors, type StoredAccount } from "./store";

// An older Page sign-in has no saved publishing permission. An Instagram sign-in may already
// authorize the same Page. Keep that Page token in memory only, tied to both connections.
type Grant = NonNullable<StoredAccount["instagramPublishing"]>;
type PageLogin = Pick<StoredAccount, "key" | "projectId" | "issuer" | "connectedAt" | "token">;
type Link = { user: string; page: PageLogin; token: string };
const links = new WeakMap<Grant, Link>();
const inconclusive = new WeakSet<Grant>();
const checking = new WeakMap<Grant, { pages: PageLogin[]; done: Promise<void> }>();

const connected = (a: StoredAccount) => a.via === "login" && !!a.token && a.loginStatus !== "needs_reconnect";
const legacyPage = (a: StoredAccount) => a.platform === "facebook" && connected(a) && !a.publishingPermission;
const usable = (a: StoredAccount): a is StoredAccount & { instagramPublishing: Grant } =>
  a.platform === "instagram" && connected(a) && !!a.instagramPublishing?.token && publishingPermission(a) === "granted";
const together = (a: PageLogin, b: PageLogin) => a.projectId === b.projectId && (a.issuer ?? "local") === (b.issuer ?? "local");
const samePage = (a: PageLogin, b: PageLogin) =>
  a.key === b.key && together(a, b) && a.connectedAt === b.connectedAt && a.token === b.token;

/** Resolve for publishing and for the permission indicator only. Analytics keeps using the Page's own sign-in. */
export function publishingAccounts(user: string): StoredAccount[] {
  const accounts = readConnectors(user).accounts;
  return accounts.map((page) => {
    if (!legacyPage(page)) return page;
    for (const ig of accounts) {
      if (!usable(ig) || !together(ig, page)) continue;
      const link = links.get(ig.instagramPublishing);
      if (link?.user === user && samePage(page, link.page)) return { ...page, token: link.token, publishingPermission: "granted", publishingCheckFailed: inconclusive.has(ig.instagramPublishing) || undefined };
    }
    return page;
  });
}

/** A due post can start at the same time as the server's initial permission check. */
export async function readyToPublish(user: string, keys: string[]) {
  const accounts = readConnectors(user).accounts;
  const pages = accounts.filter((a) => keys.includes(a.key) && legacyPage(a));
  if (pages.length) {
    const sources = accounts.filter(usable).filter((ig) => pages.some((page) => together(ig, page)));
    await Promise.all(sources.map((ig) => checking.get(ig.instagramPublishing)?.done));
  }
  return publishingAccounts(user);
}

/** Run with the connector refresh, never as a side effect of opening Settings or listing accounts in chat. */
export async function checkLinkedPages(user: string, key?: string): Promise<void> {
  const accounts = readConnectors(user).accounts;
  const pages = accounts.filter(legacyPage);
  if (!pages.length) return;
  const checks = accounts.filter(usable).map((ig) => {
    const candidates = pages.filter((p) => together(p, ig));
    if (!candidates.length || (key && ig.key !== key && !candidates.some((p) => p.key === key))) return;
    const grant = ig.instagramPublishing;
    const running = checking.get(grant);
    if (running && running.pages.length === candidates.length && running.pages.every((p, i) => samePage(p, candidates[i]!))) return running.done;
    const check = linkedPageForPublishing(grant.token, ig.platformId).then((found) => {
      if (checking.get(grant)?.done !== check) return;
      const current = findAccount(user, ig.key);
      if (!current || current.instagramPublishing !== grant || !usable(current) || !together(current, ig)) return;
      if (found === undefined) {
        if (links.has(grant) && !inconclusive.has(grant)) {
          inconclusive.add(grant);
          announce(user, "connectors");
        }
        return;
      }
      inconclusive.delete(grant);
      const target = candidates.find((p) => p.platformId === found?.id);
      const now = target && findAccount(user, target.key);
      const changed = links.delete(grant);
      if (found && target && now && legacyPage(now) && samePage(now, target)) {
        const { key, projectId, issuer, connectedAt, token } = now;
        links.set(grant, { user, page: { key, projectId, issuer, connectedAt, token }, token: found.token });
      } else if (!changed) return;
      announce(user, "connectors");
    }).finally(() => {
      if (checking.get(grant)?.done === check) checking.delete(grant);
    });
    checking.set(grant, { pages: candidates, done: check });
    return check;
  });
  await Promise.all(checks);
}
