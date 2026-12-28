import { unavailableDestinations } from "@contracts/social";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router";
import { RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { canChange, canUse, useMe } from "@/lib/auth";
import { addAccount as addInstagram, patchAccount as patchInstagram } from "@/lib/instagram";
import { useCachedLoad } from "@/lib/local-cache";
import { patchProject } from "@/lib/workshop";
import { useWorkspace } from "@/lib/workspace";
import {
  LOGINS,
  PLATFORMS,
  addHandle,
  disconnectAccount,
  dropChoice,
  getConnectors,
  linkAccount,
  loginHref,
  loginOffered,
  pullAccountNow,
  type ConnectedAccount,
  type ConnectorsView,
  type LoginKind,
  type OwnInstagram,
  type SocialPlatform,
} from "@/lib/connectors";
import { DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Card, ErrorRow, InfoTip, SettingsDialog, SettingsDialogContent, ListRow, LoadingRow, RowMenu, Section, Status, WorkspacePick, WorkspaceTag, moveItems, saveFailed, useSettingsWorkspace, InUse, type RowMenuItem } from "./ui";
import { ApifyKeyRow } from "./ApiKeysSection";
import { PlatformLogo } from "./PlatformLogos";
import { AccountChoices, CopySignInLink, at, summaryOf } from "./SocialSignIn";
import { MetaAccessGuide, MetaSignInButton } from "./MetaAccess";
import { inputCls, msg } from "./helpers";
import { cn } from "@/lib/utils";
import type { SearchRowId } from "./search";

const loginOf = (p: SocialPlatform): LoginKind | undefined => PLATFORMS.find((x) => x.id === p)?.login;

/** The time of the newest platform sign-in in the list (the server's clock), 0 with none. */
export const newestSignIn = (accounts: readonly ConnectedAccount[]) => Math.max(0, ...accounts.filter((a) => a.via === "login").map((a) => a.connectedAt));
/** The accounts a platform sign-in connected after `since` (a time from newestSignIn, so one clock is compared with itself). */
export const signedInSince = (accounts: readonly ConnectedAccount[], since: number) => accounts.filter((a) => a.via === "login" && a.connectedAt > since);


/** An account read from its public page (Apify), not signed in to: the numbers only the platform's sign-in gives are missing. */
export const NOT_SIGNED_IN = "Not signed in";
/** The tooltip on a "Not signed in" account: what the platform's sign-in would add. */
export function missingWithoutSignIn(p: SocialPlatform): string {
  const gives = LOGINS.find((l) => l.id === loginOf(p))?.gives;
  return gives ? `Public posts only. Signing in adds ${gives.charAt(0).toLowerCase()}${gives.slice(1)}` : "Public posts only";
}
/** "Not signed in", with what is missing on hover. */
const notSignedIn = (p: SocialPlatform) => (
  <span title={missingWithoutSignIn(p)}>
    <Status tone="attention">{NOT_SIGNED_IN}</Status>
  </span>
);

/** Meta lets an app read an Instagram account only when it is a professional one (Business or Creator) linked to a Page. */
const IG_NEEDS = "Needs a Business or Creator account linked to a Facebook Page";

/** One row of the list: a platform's account, or the platform's sign-in on this server. */
export interface PlatformRow {
  platform: SocialPlatform;
  label: string;
  /** The account's @handle and numbers, or what adding one needs on this platform ("" = nothing to say). */
  summary: string;
  /** "Add" opens the platform's Add dialog (its sign-in, or a handle read from the public page); none = an account is there. */
  button?: "Add";
  /** An account the person connected (its workspace is its `projectId`; none = no workspace: listed in each, its numbers used by none). */
  account?: ConnectedAccount;
  /** Instagram: the person's own account in the Analyzer, when no sign-in account is there (its workspace is the one that links it). */
  own?: OwnInstagram;
}

type Platform = (typeof PLATFORMS)[number];
const accountRow = (p: Platform, account: ConnectedAccount): PlatformRow => ({ platform: p.id, label: p.label, summary: summaryOf(account.handle, account.stats?.followers), account });
const ownRow = (p: Platform, own: OwnInstagram): PlatformRow => ({ platform: p.id, label: p.label, summary: summaryOf(own.handle, own.followers), own });
/**
 * A platform with no account: its Add. Only a platform the app has a sign-in for (owner, 2026-11-26: "keep what we
 * can use"): X has none, so it is not offered. An X account added before keeps its row (accountRow).
 */
const addRow = (p: Platform): PlatformRow[] => (p.login ? [{ platform: p.id, label: p.label, summary: "", button: "Add" }] : []);

type RowsView = Pick<ConnectorsView, "logins" | "apify" | "accounts" | "instagram">;

/**
 * Social accounts for one workspace: each platform in the order of PLATFORMS, with all accounts linked to the workspace
 * or its Add button. An unassigned account is never shown as belonging to a workspace.
 */
export function platformRows(view: RowsView, projectId?: string): PlatformRow[] {
  return PLATFORMS.flatMap((p): PlatformRow[] => {
    const accounts = view.accounts.filter((a) => a.platform === p.id && a.projectId === projectId);
    if (accounts.length) return accounts.map((a) => accountRow(p, a));
    if (p.id === "instagram") {
      const own = view.instagram.find((x) => x.projectId === projectId && (projectId || x.mine));
      if (own) return [ownRow(p, own)];
    }
    return addRow(p);
  });
}

/**
 * Social accounts for all workspaces: every account the person has, in the order of PLATFORMS, and the Add button of a
 * platform with none. An Instagram account in the Analyzer that a sign-in account fills is that account's one row.
 */
export function everyRow(view: RowsView): PlatformRow[] {
  return PLATFORMS.flatMap((p): PlatformRow[] => {
    const accounts = view.accounts.filter((a) => a.platform === p.id);
    const filled = new Set(accounts.map((a) => a.analyzerId));
    const own = p.id === "instagram" ? view.instagram.filter((x) => !filled.has(x.id)) : [];
    const rows = [...accounts.map((a) => accountRow(p, a)), ...own.map((x) => ownRow(p, x))];
    return rows.length ? rows : addRow(p);
  });
}

/**
 * Settings → Social accounts (the Workspace group): the accounts the app reads, one row each with its … menu, and one Add
 * button per platform with none. All workspaces: every account, each with its workspace; one workspace: its accounts and
 * the ones in every workspace. `projectId` pins it to one workspace (the workspace form, a new workspace's accounts
 * step): the card alone. `back` = where a sign-in returns. `compact` = the form behind a tool's "An Apify key" need
 * (setup/ToolNeeds.tsx): the Apify key row, and a sign-in row only for a platform this server has its own app for. A
 * sign-in that would come from the sign-in service is not offered there: that form cannot know it will finish, and a row
 * that ends nowhere is worse than no row.
 */
export function ConnectorsSection({ back = "/settings/connectors", compact, projectId: pinned, title }: {
  sub?: string;
  back?: string;
  compact?: boolean;
  /** One workspace's accounts (the workspace form): no selector, and a platform with nothing to add has no row. */
  projectId?: string;
  /** With `projectId`: the heading over the card, drawn only while there is a row under it. */
  title?: string;
}) {
  const w = useSettingsWorkspace("list");
  const user = useMe();
  const me = user?.username;
  const editable = canChange(user, "instagram") || canChange(user, "workshop");
  const all = !pinned && w.all;
  const current = pinned ?? w.id;
  const windowProject = useWorkspace((s) => s.currentProjectId);
  const destination = current ?? windowProject ?? undefined;
  const { data: view, error, refresh } = useCachedLoad<ConnectorsView>("/api/connectors", () => getConnectors(destination, all), {
    own: true, workspace: all ? `all:${destination ?? ""}` : destination,
  });
  const [params, setParams] = useSearchParams();
  // The sign-in service is asked only when the person acts (Add, Sign in), never to draw the rows. `off`: the sign-ins it
  // then said it does not offer, said on their rows until the page is left; `asking`: the one being asked for now.
  const [off, setOff] = useState<LoginKind[]>([]);
  const [asking, setAsking] = useState<LoginKind | null>(null);
  // the platform whose Add dialog is open
  const [add, setAdding] = useState<{ platform: SocialPlatform; projectId?: string } | null>(null);
  const adding = add?.platform ?? null;
  const addTo = add?.projectId ?? destination;
  const offered = async (kind: LoginKind, view: ConnectorsView): Promise<boolean> => {
    if (!view.logins[kind]) return false;
    // this server's own app: nothing to ask
    if (!view.viaService?.includes(kind)) return true;
    setAsking(kind);
    const on = await loginOffered(kind).catch(() => false);
    setAsking(null);
    setOff((was) => (on ? was.filter((k) => k !== kind) : [...new Set([...was, kind])]));
    return on;
  };

  const reload = useCallback(() => refresh().catch(() => {}), [refresh]);
  // A sign-in can finish in another browser. Keep the guide open until a new choice or account
  // arrives for this sign-in. Reconnecting a specific account never returns a picker.
  const waiting = useRef<{
    since: number;
    platform: SocialPlatform;
    projectId?: string;
    reconnect?: string;
    choiceId?: string;
    closeNotice?: () => void;
  } | null>(null);
  useEffect(() => {
    waiting.current = null;
    setAdding(null);
  }, [destination]);
  useEffect(() => {
    if (!view || waiting.current === null) return;
    const { since, platform, projectId, reconnect, choiceId, closeNotice } = waiting.current;
    const choosing = !reconnect && view.choose && view.choose.id !== choiceId && view.choose.projectId === projectId && view.choose.platform === platform;
    const named = signedInSince(view.accounts, since).filter((a) =>
      a.platform === platform && a.projectId === projectId && (!reconnect || a.key === reconnect));
    if (!choosing && !named.length) return;
    waiting.current = null;
    closeNotice?.();
    if (choosing) return;
    setAdding(null);
    toast(`${named.map((a) => at(a.handle)).join(", ")} connected`);
  }, [view]);
  // a sign-in that returned several accounts asks which one: the Add dialog gives way to that choice
  useEffect(() => {
    if (view?.choose) setAdding(null);
  }, [view?.choose]);
  // a sign-in from the Mac app finishes in the computer's browser: coming back to the window shows the new account
  useEffect(() => {
    const onFocus = () => void reload();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [reload]);
  // a pull runs on the server: look again a few times
  const watch = () => [4, 10, 25, 60].forEach((s) => window.setTimeout(() => void reload(), s * 1000));
  const act = (p: Promise<unknown>) => p.then(reload).catch((e) => saveFailed(msg(e)));
  // the workspace a new account goes to: the pinned or picked one; from All workspaces, the window's
  const rowsOf = (view: ConnectorsView) => (all ? everyRow(view) : platformRows(view, current ?? undefined));

  // the sign-in comes back here with the result: say it once, then drop it from the address
  useEffect(() => {
    const connected = params.get("connected");
    const failed = params.get("error");
    if (!connected && !failed) return;
    if (failed) saveFailed(failed);
    else {
      toast(connected === "1" ? "Account connected" : `${connected} accounts connected`);
      watch();
    }
    setParams((p) => (p.delete("connected"), p.delete("error"), p.delete("pick"), p), { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Meta links open Add so the person sees how to choose a Page before leaving. A link on its own never asks the sign-in service.
  useEffect(() => {
    const add = params.get("add");
    if (!add || compact || !view) return;
    const row = rowsOf(view).find((r) => r.platform === add && r.button);
    const login = row && loginOf(row.platform);
    if (row && login && view.logins[login]) {
      if (login === "meta") {
        if (editable) setAdding({ platform: row.platform });
      } else if (!view.viaService?.includes(login)) void choose(row.platform);
    }
    setParams((p) => (p.delete("add"), p), { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `choose` is below the two returns this effect also stops at
  }, [params, view]);

  if (!view) {
    if (pinned && !error) return null;
    return (
      <>
        <WorkspacePick mode="list" />
        <Section title="Social accounts">
          <Card>{error ? <ErrorRow title="Could not load social accounts" detail={error} retry={() => void reload()} /> : <LoadingRow />}</Card>
        </Section>
      </>
    );
  }

  const rows = rowsOf(view);
  if (!compact && pinned && !rows.length) return null;
  // The same destination goes into both the browser navigation and the link copied for another browser.
  const waitFor = (platform: SocialPlatform, projectId?: string, reconnect?: string, closeNotice?: () => void) => {
    const since = newestSignIn(view.accounts.filter((a) => a.projectId === projectId && a.platform === platform));
    waiting.current = { since, platform, projectId, reconnect, choiceId: view.choose?.id, closeNotice };
  };
  const choose = async (platform: SocialPlatform, projectId = destination) => {
    const login = loginOf(platform);
    if (!login || !(await offered(login, view))) return;
    waitFor(platform, projectId);
    window.location.assign(loginHref(login, { back, projectId, platform }));
  };
  const copyButton = (platform: SocialPlatform, compact = false, projectId = destination, reconnect?: string) => {
    const login = loginOf(platform);
    if (!editable || !login || !view.logins[login] || off.includes(login)) return null;
    const href = loginHref(login, { back, projectId, platform, reconnect });
    return <CopySignInLink key={`copy:${href}`} href={href} platform={platform} compact={compact} disabled={!!asking}
      onStart={(closeNotice) => waitFor(platform, projectId, reconnect, closeNotice)} />;
  };
  const choice = view.choose;
  const retry = choice?.platform;
  const picker = editable && choice && (all || choice.projectId === destination) && (
    <ChooseAccountDialog key={choice.id} choose={choice} accounts={[...view.accounts, ...(view.elsewhere ?? [])]} onDone={() => void reload()}>
      {retry && (
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" disabled={!!asking} onClick={() => void choose(retry, choice.projectId)}>Sign in again</Button>
          {copyButton(retry, false, choice.projectId)}
        </div>
      )}
    </ChooseAccountDialog>
  );

  if (compact) {
    const login = loginOf("instagram");
    const available = login && view.logins[login] && !off.includes(login);
    return <Card>
      {available ? <ListRow title="Instagram" subtitle="Sign in to read your posts and numbers."
        actions={<><MetaSignInButton platform="instagram" label="Sign in to Instagram" disabled={!!asking} onContinue={() => void choose("instagram")} />{copyButton("instagram", true)}</>} /> :
        <p className="p-3 text-sm text-muted-foreground">Instagram sign-in is unavailable here. An Apify key lets you read public posts.</p>}
      <ApifyKeyRow onChanged={() => void reload()} />
      {picker}
    </Card>;
  }

  // An account by its handle, read from its public page on the person's Apify key. Instagram's is the Analyzer's account
  // marked Mine, linked to the workspace when that workspace has no Instagram yet.
  const addByHandle = async (platform: SocialPlatform, handle: string) => {
    const pid = addTo;
    if (platform === "instagram") {
      const acc = await addInstagram(handle, { mine: true, run: "now", projectId: pid });
      if (pid && !view.instagram.some((x) => x.projectId === pid)) await patchProject(pid, { accountId: acc.id });
    } else await addHandle(platform, handle, pid);
    await reload();
    watch();
  };

  // A row menu's moves. With one workspace an account in none can still be put in it (the Workshop gets a linked account's numbers).
  const only = w.workspaces.length === 1 ? w.workspaces[0] : undefined;
  const moves = (a: ConnectedAccount): RowMenuItem[] => {
    const move = (to: string | null) => act(linkAccount(a.key, to, a.projectId ?? null));
    return only && !a.projectId ? [{ label: `Move to ${only.name}`, onSelect: () => move(only.id) }] : moveItems(w.workspaces, a.projectId, move, false);
  };
  // Instagram's link is on the workspace record (its accountId), one account a workspace: it moves to a workspace of the
  // person's own with none, and with no workspace it is shown only while it is the one marked Mine
  const moveOwn = async (own: OwnInstagram, to: string | null) => {
    if (to) await patchProject(to, { accountId: own.id });
    if (own.projectId) await patchProject(own.projectId, { accountId: null });
  };
  const ownMoves = (own: OwnInstagram): RowMenuItem[] => [
    ...w.workspaces.filter((p) => (!me || p.owner === me) && !p.accountId).map((p) => ({ label: `Move to ${p.name}`, onSelect: () => act(moveOwn(own, p.id)) })),
  ];
  // an account not signed in to: Sign in where this server has the platform's sign-in, never "Connected"
  const signIn = (platform: SocialPlatform, projectId?: string) => {
    const login = loginOf(platform);
    return login && view.logins[login] ? (
      <>
        {login === "meta" ? (
          <MetaSignInButton platform={platform} label="Sign in" ariaLabel={`Sign in to ${platform}`} disabled={asking === login} onContinue={() => void choose(platform, projectId)} />
        ) : (
          <Button size="sm" variant="outline" aria-label={`Sign in to ${platform}`} disabled={asking === login} onClick={() => void choose(platform, projectId)}>
            Sign in
          </Button>
        )}
        {copyButton(platform, true, projectId)}
      </>
    ) : null;
  };
  // an account is the person's, not one workspace's: Disconnect takes it out of them all
  const disconnect = (handle: string, onSelect: () => unknown): RowMenuItem => ({
    label: "Disconnect",
    destructive: true,
    confirm: { title: `Disconnect ${at(handle)}?`, body: w.many ? "The account is removed from every workspace." : undefined, ok: "Disconnect" },
    onSelect,
  });

  const seenPlatforms = new Set<SocialPlatform>();
  const rowId = (platform: SocialPlatform): SearchRowId | undefined => {
    if (seenPlatforms.has(platform)) return undefined;
    seenPlatforms.add(platform);
    return `platform-${platform}` as SearchRowId;
  };

  const available = editable && addTo
    ? (view.elsewhere ?? view.accounts.filter((a) => a.via === "login")).filter((a) => a.platform === adding && a.projectId !== addTo)
    : [];
  const card = (
    <Card>
      {rows.map((r) =>
        r.own ? (
          <ListRow
            key={r.own.id}
            id={rowId(r.platform)}
            icon={<PlatformLogo platform={r.platform} className="size-4" />}
            title={r.label}
            subtitle={r.summary}
            status={
              <span className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                {all && <WorkspaceTag id={r.own.projectId} none="No workspace" />}
                {!r.own.signedIn && notSignedIn(r.platform)}
              </span>
            }
            actions={
              <>
                {r.own.signedIn ? <InUse>Signed in</InUse> : signIn(r.platform, r.own.projectId)}
                {/* not the person's own account after it: the Analyzer keeps it as a followed account, no workspace links it */}
                <RowMenu label={`${at(r.own.handle)} actions`} items={[...ownMoves(r.own), disconnect(r.own.handle, () => void act(patchInstagram(r.own!.id, { mine: false })))]} />
              </>
            }
          />
        ) : r.account ? (
          <AccountRow
            key={r.account.key}
            id={rowId(r.platform)}
            row={r}
            a={r.account}
            back={back}
            tag={all}
            signIn={signIn(r.platform, r.account.projectId)}
            copy={copyButton(r.platform, true, r.account.projectId, r.account.key)}
            items={[
              ...(editable && r.platform === "facebook" ? [{ label: "Add another Page", onSelect: () => setAdding({ platform: "facebook", projectId: r.account!.projectId }) }] : []),
              { label: "Read again", icon: <RefreshCw />, onSelect: () => void act(pullAccountNow(r.account!.key).then(watch)) },
              ...moves(r.account),
              disconnect(r.account.handle, () => void act(disconnectAccount(r.account!.key))),
            ]}
          />
        ) : (
          <ListRow
            key={r.platform}
            id={rowId(r.platform)}
            icon={<PlatformLogo platform={r.platform} className="size-4" />}
            title={r.label}
            subtitle={r.summary}
            actions={
              r.button && (
                <Button size="sm" variant="outline" aria-label={`${r.button} ${r.label}`} onClick={() => setAdding({ platform: r.platform })}>
                  {r.button}
                </Button>
              )
            }
          />
        ),
      )}
      <AddAccountDialog
        platform={adding}
        signIn={!!adding && !!loginOf(adding) && !!view.logins[loginOf(adding)!] && !off.includes(loginOf(adding)!)}
        needsKey={!view.apify.configured || view.apify.valid === false}
        onKey={() => void reload()}
        busy={!!asking}
        onClose={() => setAdding(null)}
        onSignIn={(p) => void choose(p, addTo)}
        copy={adding && copyButton(adding, false, addTo)}
        existing={available.length > 0 && (
          <AccountChoices
            options={available}
            accounts={available}
            projectId={addTo}
            onDone={() => { setAdding(null); void reload(); }}
          />
        )}
        onAdd={addByHandle}
      />
      {picker}
    </Card>
  );
  if (pinned) return title ? <Section title={title}>{card}</Section> : card;
  return (
    <>
      <WorkspacePick mode="list" />
      <Section
        id="social-platforms"
        title="Social accounts"
        action={
          <div className="flex flex-wrap gap-1">
            {canUse(user, "media") && <Button asChild size="sm" variant="outline"><Link to="/scheduler">Publisher</Link></Button>}
            <Button asChild size="sm" variant="ghost"><Link to="/?setup=social">Setup steps</Link></Button>
          </div>
        }
      >
        {card}
        <p className="text-xs text-muted-foreground">Publishing supports Instagram, Facebook and YouTube Shorts. Unavailable for publishing · {unavailableDestinations.join(", ")}.</p>
      </Section>
    </>
  );
}

/** A row with an account: its numbers, its workspace (All workspaces), a sign-in that ran out, and its … menu. */
function AccountRow({ id, row, a, back, tag, items, signIn, copy }: { id?: SearchRowId; row: PlatformRow; a: ConnectedAccount; back: string; tag: boolean; items: RowMenuItem[]; signIn: ReactNode; copy: ReactNode }) {
  const login = loginOf(a.platform);
  const needsSignIn = a.loginStatus === "needs_reconnect";
  const publicOnly = a.via !== "login";
  const meta = !publicOnly && login === "meta";
  const reconnect = login && loginHref(login, { back, platform: a.platform, projectId: a.projectId, reconnect: a.key });
  const status: ReactNode = needsSignIn ? (
    <Status tone="attention">Needs sign-in</Status>
  ) : a.pullError ? (
    <Status tone="broken">{a.pullError}</Status>
  ) : publicOnly ? (
    notSignedIn(a.platform)
  ) : a.publishingPermission === "missing" ? (
    <Status tone="attention">No publishing permission</Status>
  ) : a.publishingPermission === "expired" ? (
    <Status tone="attention">Publishing permission expired</Status>
  ) : a.publishingCheckFailed ? (
    <Status tone="attention">Last check failed. Using previously verified Page access.</Status>
  ) : meta && !a.publishingPermission ? (
    <Status tone="attention">Publishing permission unverified</Status>
  ) : undefined;
  return (
    <ListRow
      id={id}
      wrap
      className="max-sm:[&>div:last-child]:flex-wrap"
      icon={<PlatformLogo platform={a.platform} className="size-4" />}
      title={row.label}
      subtitle={row.summary}
      status={
        (tag || status || meta) && (
          <span className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
            {tag && <WorkspaceTag id={a.projectId} none="No workspace" />}
            {status}
            {meta && <span className="basis-full">
              Messages and private replies · {a.messaging == null ? "Unverified" : a.messaging ? "Granted" : "Needs permission"}
              {" · "}Ad results · {a.adReporting == null ? "Unverified" : a.adReporting ? "Granted" : "Needs permission"}
            </span>}
          </span>
        )
      }
      actions={
        <>
          {!status && <InUse>{a.publishingPermission === "granted" ? "Publishing permission granted" : "Signed in"}</InUse>}
          {publicOnly && !needsSignIn && signIn}
          {(needsSignIn || meta || (!publicOnly && login === "google" && a.publishingPermission !== "granted")) && reconnect && copy && (
            <>
              {meta ? (
                <MetaSignInButton key={reconnect} platform={a.platform} label="Sign in again" account={at(a.handle)} href={reconnect} />
              ) : (
                <Button asChild size="sm" variant="outline"><a href={reconnect}>Sign in again</a></Button>
              )}
              {copy}
            </>
          )}
          <RowMenu label={`${at(a.handle)} actions`} items={items} />
        </>
      }
    />
  );
}

/** Closing leaves all accounts in their original workspaces. */
function ChooseAccountDialog({ choose, accounts, onDone, children }: {
  choose: NonNullable<ConnectorsView["choose"]>;
  accounts: NonNullable<ConnectorsView["elsewhere"]>;
  onDone: () => void;
  children: ReactNode;
}) {
  return (
    <SettingsDialog open onOpenChange={(o) => !o && void dropChoice(choose).catch((e) => saveFailed(msg(e))).finally(onDone)}>
      <SettingsDialogContent aria-describedby={undefined} className="max-h-[90vh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{choose.platform === "facebook" ? "Choose a Page" : "Choose an account"}</DialogTitle>
        </DialogHeader>
        <AccountChoices options={choose.options} accounts={accounts} projectId={choose.projectId} choice={choose} onDone={onDone} />
        {choose.platform && loginOf(choose.platform) === "meta" && (
          <details className="space-y-2 text-sm">
            <summary className="cursor-pointer font-medium">{choose.platform === "facebook" ? "Page missing?" : "Instagram account missing?"}</summary>
            <p>Only accounts shared by Meta appear here. Sign in again to change which ones are shared.</p>
            <MetaAccessGuide platform={choose.platform} />
          </details>
        )}
        {children}
      </SettingsDialogContent>
    </SettingsDialog>
  );
}

/** Add one platform's account: with its sign-in where this server has one, or by handle (public posts only). */
function AddAccountDialog({ platform, signIn, needsKey, busy, onClose, onSignIn, copy, existing, onAdd, onKey }: {
  platform: SocialPlatform | null;
  signIn: boolean;
  copy: ReactNode;
  existing: ReactNode;
  /** No Apify key that works (none, or one Apify refused: the server keeps it): its row sits under the handle, so setup can add it without leaving the dialog. */
  needsKey: boolean;
  onKey: () => void;
  busy: boolean;
  onClose: () => void;
  onSignIn: (p: SocialPlatform) => void;
  onAdd: (p: SocialPlatform, handle: string) => Promise<void>;
}) {
  const [handle, setHandle] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // what the dialog opens on: its main action. By itself it would open on the first thing that takes focus, the info
  // mark, whose bubble then covered the dialog before anything was pressed
  const first = useRef<HTMLElement | null>(null);
  const [keyRow, setKeyRow] = useState(false);
  useEffect(() => {
    setHandle("");
    setError(null);
    setKeyRow(false);
  }, [platform]);
  // the key row stays once shown, until the dialog closes: taken away as its key was saved, it took along the budget
  // question that save asks. A key that works clears the "Needs an Apify key" an Add before it left; a refused one doesn't
  useEffect(() => {
    if (platform && needsKey) setKeyRow(true);
    if (!needsKey) setError(null);
  }, [platform, needsKey]);
  const label = PLATFORMS.find((p) => p.id === platform)?.label ?? "";
  const meta = signIn && platform && loginOf(platform) === "meta";
  const gives = platform ? LOGINS.find((l) => l.id === loginOf(platform))?.gives : undefined;
  const add = async () => {
    if (!platform) return;
    setSaving(true);
    setError(null);
    try {
      await onAdd(platform, handle.trim());
      onClose();
    } catch (e) {
      setError(msg(e));
    } finally {
      setSaving(false);
    }
  };
  return (
    <SettingsDialog open={!!platform} onOpenChange={(o) => !o && onClose()}>
      <SettingsDialogContent
        aria-describedby={undefined}
        className={cn("max-h-[90dvh] gap-5 overflow-y-auto sm:max-w-md", meta && "max-sm:gap-3 max-sm:p-4")}
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          first.current?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>{`Add ${label}`}</DialogTitle>
        </DialogHeader>
        {existing}
        {signIn && platform && (
          <>
            <div className="space-y-1.5">
              <div className="flex items-center text-xs font-medium">
                With sign-in
                <InfoTip label="With sign-in" text={platform === "instagram" ? `${gives}. ${IG_NEEDS}.` : `${gives}.`} />
              </div>
              <MetaAccessGuide platform={platform} />
              <div className={cn("flex flex-wrap gap-2", meta && "max-sm:[&>button]:flex-auto")}>
                <Button ref={(el) => void (first.current = el)} type="button" className="flex-1" disabled={busy} onClick={() => onSignIn(platform)}>
                  {/* Instagram signs in through the Facebook login */}
                  {`Sign in with ${platform === "instagram" ? "Facebook" : label}`}
                </Button>
                {copy}
              </div>
            </div>
            <div className="flex items-center gap-3 text-xs text-muted-foreground">
              <span className="h-px flex-1 bg-border" />
              or
              <span className="h-px flex-1 bg-border" />
            </div>
          </>
        )}
        <form
          className="space-y-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            if (!saving) void add();
          }}
        >
          <div className="flex items-center text-xs font-medium">
            <label htmlFor="add-account-handle">Without sign-in</label>
            <InfoTip label="Without sign-in" text={`Any ${label} account by its handle: its public posts and numbers only.`} />
          </div>
          <div className="flex gap-2">
            <div className={cn(inputCls, "flex h-9 min-w-0 flex-1 items-center gap-0.5 px-3 text-sm focus-within:border-violet-500")}>
              <span className="text-muted-foreground" aria-hidden>@</span>
              <input id="add-account-handle" ref={(el) => void (el && !signIn && (first.current = el))} className="min-w-0 flex-1 bg-transparent outline-none" value={handle} onChange={(e) => setHandle(e.target.value)} required disabled={saving} />
            </div>
            <Button type="submit" variant={signIn ? "outline" : "default"} disabled={saving}>
              {saving ? "Adding" : "Add"}
            </Button>
          </div>
          {error && <p role="alert" className="text-xs text-red-600 dark:text-red-400">{error}</p>}
        </form>
        {/* outside the form: the key's own dialog submits through React's bubbling, which would also add the handle */}
        {keyRow && (
          <div className="-mt-2 rounded-md border">
            <ApifyKeyRow onChanged={onKey} />
          </div>
        )}
      </SettingsDialogContent>
    </SettingsDialog>
  );
}
