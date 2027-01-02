import { useEffect, useRef, useState } from "react";
import type { CliId, LocalAiRow, LocalAiView } from "@contracts/local-ai";
import { KeyRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AccessKeysSection, useAccessKeys } from "./AccessKeys";
import { useLocalAi } from "./AiSetup";
import { ProviderLogo } from "./ProviderLogos";
import { installInMacAi, thisMacBridge } from "@/lib/thisMac";
import { Card, ErrorRow, ListRow, LoadingRow, RowMenu, Section, Status, saveFailed, InUse } from "./ui";
import { CopyBox } from "./copy-box";
import { shortVersion } from "./ProvidersSection";
import { fmtAgo, msg } from "./helpers";

/** The AI apps this page writes a command for. "other" is any app or script that takes the server's address and a key. */
export type AiApp = "claude" | "codex" | "other";

export const APPS: Record<AiApp, { name: string; logo?: string }> = {
  claude: { name: "Claude Code", logo: "claude" },
  codex: { name: "Codex", logo: "codex" },
  other: { name: "Another app" },
};

/**
 * ChatGPT and Claude, on a computer linked through Connect: they reach this computer through the Connect service's one
 * address, and a person adds Creator Toolset from that app's own store. listing: its page there, once it is listed (an
 * app release fills it in). A row shows only then, or while that app asks to connect (`?allow=<app>`, the link the
 * Connect sign-in page opens), so nobody is sent to add it by address.
 */
export const WEB_APPS = [
  { name: "ChatGPT", logo: "codex", listing: "" as string },
  { name: "Claude", logo: "claude", listing: "" as string },
] as const;

/** The ChatGPT and Claude rows: only on a linked computer, for an app whose store lists Creator Toolset or that is asking now. Pure, so it is tested. */
export const aiAppsShown = <T extends { name: string; listing: string }>(linked: boolean, apps: readonly T[], asking: string | null): T[] =>
  linked ? apps.filter((a) => !!a.listing || a.name.toLowerCase() === asking?.toLowerCase()) : [];

/**
 * Where a ChatGPT or Claude row stands. The computer's Install only gets it ready: it counts as installed once the AI
 * app has used the connection. Pure, so it is tested.
 */
export function webRowState(key?: { usedAt?: number }): "install" | "finish" | "installed" {
  if (!key) return "install";
  return key.usedAt ? "installed" : "finish";
}

/** Whether this computer is linked through Connect (GET /api/connect answers the Connect service's address for AI apps). */
function useConnectAddress(): string | null {
  const [ai, setAi] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    fetch("/api/connect")
      .then((r) => (r.ok ? (r.json() as Promise<{ ai?: string | null }>) : null))
      .then((j) => live && setAi(j?.ai ?? null))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return ai;
}

const NAME = "creator-toolset";

/** What to paste into Terminal for one AI app: it adds this server to that app, with the key in it. Pure, so it is tested. */
export function commandFor(app: AiApp, url: string, key: string): string {
  if (app === "claude") {
    const file = '"$HOME/.config/creator-toolset/creator-toolset-claude.json"';
    const entry = JSON.stringify({ type: "http", url, headersHelper: "cat " + file });
    return [
      `(umask 077 && mkdir -p "$HOME/.config/creator-toolset" && cat > ${file} <<'EOF'`,
      JSON.stringify({ Authorization: "Bearer " + key }),
      "EOF",
      `) && chmod 600 ${file} && (`,
      `claude mcp remove --scope user ${NAME} 2>/dev/null`,
      `claude mcp add-json --scope user ${NAME} '${entry.replaceAll("'", "'\\''")}'`,
      ")",
    ].join("\n");
  }
  if (app === "codex")
    return [
      `mkdir -p ~/.codex && touch ~/.codex/config.toml && chmod 600 ~/.codex/config.toml`,
      `codex mcp remove ${NAME} >/dev/null 2>&1`,
      `cat >> ~/.codex/config.toml <<'EOF'`,
      ``,
      `[mcp_servers.${NAME}]`,
      `url = "${url}"`,
      `http_headers = { Authorization = "Bearer ${key}" }`,
      `EOF`,
    ].join("\n");
  return `Address: ${url}\nHeader:  Authorization: Bearer ${key}`;
}

/** One AI app's key as the server lists it (api/auth.ts GET /api-key, `ai`). */
export interface AiKeyInfo {
  id: string;
  name: string;
  at: number;
  last4: string;
  usedAt?: number;
}

async function json<T>(r: Response): Promise<T> {
  const j = (await r.json().catch(() => null)) as { error?: string } | null;
  if (!r.ok) throw new Error(j?.error || `Request failed (${r.status})`);
  return j as T;
}

/** What the Headless access rows read: the AI apps' keys and what this computer has. Shared by the page and setup's last screen. */
export function useOwnAi() {
  // both lists are their saved copy at once (the keys' and the computer's AI apps', shared with Access keys and Providers)
  const stored = useAccessKeys();
  const apps = useLocalAi();
  const keys: AiKeyInfo[] | null = stored.data ? (stored.data.ai ?? []) : null;
  // an answer that never came reads as "not this computer": the rows are then the ones for a server elsewhere
  const local: LocalAiView | null = apps.data ?? (apps.error ? { local: false, rows: [] } : null);
  const load = () => {
    void stored.refresh().catch(() => {});
    void apps.refresh().catch(() => {});
  };

  const disconnect = (id: string) =>
    fetch(`/api/auth/api-key?id=${encodeURIComponent(id)}`, { method: "DELETE" })
      .then((r) => json<NonNullable<typeof stored.data>>(r))
      .then((k) => stored.set(k))
      .catch((e) => (saveFailed(msg(e)), void load()));
  return { keys, local, error: stored.error, load, disconnect };
}

/**
 * Settings → Headless access: the other way round from Providers. Providers is the AI the app uses; this page lets an AI
 * app (Claude Code, Codex, a script) use the app for this account, each with a key of its own.
 * On the computer the server runs on, each AI app found is one row with one button, the next thing to do (Sign in,
 * Update, Install).
 * On a server that is not this computer the rows and their Install are the same: the Mac app adds it to the AI app on
 * this Mac; in a browser, where nothing can run on the computer, the click shows the line to run in Terminal.
 * Under them, open: the keys of AI apps with no row here, and the access keys.
 */
export function OwnAiSection() {
  const { keys, local, error, load, disconnect } = useOwnAi();
  // back from finishing in ChatGPT or Claude: read the keys again, so the row says Installed
  useEffect(() => {
    const again = () => load();
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const here = local?.local ? connectableRows(local) : [];
  const elsewhere = local?.local ? [] : REMOTE_APPS;
  // ChatGPT or Claude asking to connect: the Connect sign-in page sends the person here with ?allow=<app>
  const asking = typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("allow");
  const address = useConnectAddress();
  const web = aiAppsShown(!!address, WEB_APPS, asking);
  // the apps with a row of their own above are not listed again under Other AI apps
  const rowed = [...here.map((r) => r.name), ...elsewhere.map((a) => APPS[a].name), ...web.map((a) => a.name)];
  const webRow = (a: (typeof WEB_APPS)[number]) => (
    <WebAppRow key={a.name} app={a} asking={a.name.toLowerCase() === asking?.toLowerCase()} aiKey={newest(keys ?? [], a.name)} onDone={load} />
  );
  const listed = (keys ?? []).filter((k) => !rowed.includes(k.name));

  return (
    <>
      <Section id="connect-ai" title="AI apps">
        {!local || !keys ? (
          error ? <Card><ErrorRow title="Could not load AI apps" detail={error} retry={load} /></Card> : <Card><LoadingRow /></Card>
        ) : (
          <Card>
            {here.map((r) => (
              <LocalAppRow key={r.id} row={r} aiKey={keys.find((k) => k.name === r.name)} onDone={load} onDisconnect={disconnect} />
            ))}
            {elsewhere.map((a) => (
              <RemoteAppRow key={a} app={a} aiKey={keys.find((k) => k.name === APPS[a].name)} onDone={load} onDisconnect={disconnect} />
            ))}
            {web.map(webRow)}
            {address && !asking && (
              <details className="px-3 py-2 text-sm sm:px-4">
                <summary className="cursor-pointer">Connect ChatGPT or Claude by address</summary>
                <p className="my-2 text-muted-foreground">If the app accepts a custom connector, paste this address there. Sign in and choose this computer. Keep Creator Toolset open while you work.</p>
                <CopyBox text={address} />
              </details>
            )}
            <OtherAppRow onMade={load} />
          </Card>
        )}
      </Section>

      {keys && listed.length > 0 && (
        <Section title="Other AI apps">
          <Card>
            {listed.map((k) => (
              <ListRow key={k.id} icon={<AppIcon name={k.name} />} title={k.name} subtitle={usedText(k)} actions={<DisconnectMenu k={k} onDisconnect={disconnect} />} />
            ))}
          </Card>
        </Section>
      )}

      <AccessKeysSection />
    </>
  );
}

const usedText = (k: AiKeyInfo) =>
  [`Installed ${new Date(k.at).toLocaleDateString(undefined, { day: "numeric", month: "short" })}`, k.usedAt ? `last used ${fmtAgo(k.usedAt)}` : "not used"].join(" · ");

function DisconnectMenu({ k, onDisconnect }: { k: AiKeyInfo; onDisconnect: (id: string) => Promise<unknown> }) {
  return (
    <RowMenu
      label={`${k.name} actions`}
      items={[
        {
          label: "Remove",
          destructive: true,
          confirm: { title: `Remove from ${k.name}?`, body: "Its access key stops working.", ok: "Remove" },
          onSelect: () => onDisconnect(k.id),
        },
      ]}
    />
  );
}

/** The AI apps a row can install into on this computer: Claude Code and Codex, when found. */
export const connectableRows = (view: LocalAiView) =>
  view.rows.filter((r): r is LocalAiRow & { id: CliId } => r.kind === "cli" && r.found && (r.id === "claude" || r.id === "codex"));

/** What a row's button does next, from what the computer reports. Pure, so each state is tested. */
export function nextStep(row: LocalAiRow, key?: { usedAt?: number }): "signin" | "update" | "connect" | "connected" {
  if (row.signedIn === false) return "signin";
  if (row.mcp === "update") return "update";
  // installed by the button (added), or by its command and since used; a command never run is not installed
  return key && (row.mcp === "added" || key.usedAt) ? "connected" : "connect";
}

const STEP_ROUTE = { signin: "/api/setup/ai/signin", update: "/api/setup/ai/update", connect: "/api/setup/ai/mcp" } as const;
const STEP_LABEL = { signin: ["Sign in", "Signing in…"], update: ["Update", "Updating…"], connect: ["Install", "Installing…"] } as const;

/**
 * One AI app on this computer, with one button: the next thing to do. Install does it here (the same `mcp add` a person
 * would type, with a key that is never shown); a Codex too old for it has Update first, an app not signed in Sign in.
 */
export function LocalAppRow({ row, aiKey, onDone, onDisconnect }: { row: LocalAiRow & { id: CliId }; aiKey?: AiKeyInfo; onDone: () => void; onDisconnect: (id: string) => Promise<unknown> }) {
  const [busy, setBusy] = useState<"signin" | "update" | "connect" | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const step = nextStep(row, aiKey);

  const go = async (s: Exclude<typeof step, "connected">) => {
    setBusy(s);
    setFailed(null);
    try {
      const res = await fetch(STEP_ROUTE[s], { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: row.id }) }).then((r) =>
        json<{ ok: boolean; message?: string; failed?: Array<{ message: string }> }>(r),
      );
      if (!res.ok) setFailed(res.failed?.[0]?.message ?? res.message ?? "It didn't work. Try again.");
    } catch (e) {
      setFailed(msg(e));
    } finally {
      setBusy(null);
      onDone();
    }
  };

  const [command, setCommand] = useState<string>();
  const [loading, setLoading] = useState(false);
  const currentRequest = useRef<AbortController | null>(null);
  useEffect(() => () => currentRequest.current?.abort(), [row.id, aiKey?.id]);
  const project = async (capture: "links" | "prompts" | "off") => {
    setFailed(null);
    setCommand(undefined);
    const controller = new AbortController();
    currentRequest.current = controller;
    setLoading(true);
    try {
      const response = await fetch(`/api/setup/ai/project?id=${row.id}&capture=${capture}`, { signal: controller.signal });
      const data = await json<{ command: string }>(response);
      if (!controller.signal.aborted) setCommand(data.command);
    } catch (e) {
      if (!controller.signal.aborted) setFailed(msg(e));
    } finally {
      if (currentRequest.current === controller) setLoading(false);
    }
  };
  const version = shortVersion(row.version);
  const subtitle =
    step === "connected" && aiKey ? usedText(aiKey)
    : step === "update" ? `Version ${version ?? "?"} · needs an update`
    : step === "signin" ? "Needs sign-in"
    : version ? `Version ${version}` : undefined;
  return (
    <div>
      <ListRow
        icon={<ProviderLogo driver={row.id} className="size-4" />}
        title={row.name}
        subtitle={subtitle}
        status={failed ? <Status tone="broken">{failed}</Status> : undefined}
        actions={
          step === "connected" && aiKey ? (
            <>
              <InUse>Installed</InUse>
              <DisconnectMenu k={aiKey} onDisconnect={onDisconnect} />
            </>
          ) : step !== "connected" ? (
            <Button size="sm" disabled={!!busy} onClick={() => void go(step)}>
              {busy ? STEP_LABEL[busy][1] : failed ? "Retry" : STEP_LABEL[step][0]}
            </Button>
          ) : null
        }
      />
      {step === "connected" && row.mcp === "added" && (
        <details className="px-4 pb-3 text-sm" onToggle={e => { if (!e.currentTarget.open) { currentRequest.current?.abort(); setCommand(undefined); } }}>
          <summary className="cursor-pointer text-muted-foreground">Project connection</summary>
          <p className="my-2">Choose what to save from prompts in this workspace, then run the command in the project folder.</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={loading} onClick={() => void project("off")}>No capture</Button>
            <Button size="sm" variant="outline" disabled={loading} onClick={() => void project("links")}>Links only</Button>
            <Button size="sm" variant="outline" disabled={loading} onClick={() => void project("prompts")}>Full prompts</Button>
          </div>
          {command && <CopyBox text={command} />}
        </details>
      )}
    </div>
  );
}

const newest = (keys: AiKeyInfo[], name: string) => keys.filter((k) => k.name === name).sort((a, b) => b.at - a.at)[0];

/**
 * ChatGPT or Claude on a linked computer. Install opens Creator Toolset's page in that app's store and gets this
 * computer ready for it (POST /api/connect/ai): the person adds it there and signs in, and no password is asked of
 * this computer. While the app asks to connect (`asking`), Allow does the same without opening the store. The row says
 * Installed once the app has used the connection; Remove takes it back here and on the Connect service.
 */
function WebAppRow({ app, asking, aiKey, onDone }: { app: (typeof WEB_APPS)[number]; asking: boolean; aiKey?: AiKeyInfo; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [allowed, setAllowed] = useState(false);
  const setGrant = (on: boolean) =>
    fetch("/api/connect/ai", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ app: app.name, on }) }).then((r) => json<{ ok: boolean }>(r));
  const state = webRowState(aiKey);
  const install = async () => {
    // the store page is opened in the press itself: a window opened after waiting for an answer is one a browser or
    // the Mac app refuses
    if (!asking && app.listing) window.open(app.listing, "_blank", "noopener");
    setBusy(true);
    setFailed(null);
    try {
      await setGrant(true);
      if (asking) setAllowed(true);
    } catch (e) {
      setFailed(msg(e));
    } finally {
      setBusy(false);
      onDone();
    }
  };
  const remove = () => setGrant(false).catch((e) => saveFailed(msg(e))).finally(onDone);
  const subtitle =
    state === "installed" && aiKey ? usedText(aiKey)
    : asking && allowed ? "Finish in the browser."
    : asking ? `${app.name} requested access to Creator Toolset on this computer.`
    : state === "finish" ? `Finish in ${app.name}: add Creator Toolset there, then Allow.`
    : undefined;
  return (
    <ListRow
      icon={<ProviderLogo driver={app.logo} className="size-4" />}
      title={app.name}
      subtitle={subtitle}
      status={failed ? <Status tone="broken">{failed}</Status> : undefined}
      actions={
        state === "installed" && aiKey ? (
          <>
            <InUse>Installed</InUse>
            <DisconnectMenu k={aiKey} onDisconnect={remove} />
          </>
        ) : asking && allowed ? null : (
          <Button size="sm" disabled={busy} onClick={() => void install()}>
            {busy ? (asking ? "Allowing…" : "Installing…") : failed ? "Retry" : asking ? "Allow" : "Install"}
          </Button>
        )
      }
    />
  );
}

/** Any other app or a script: the address and a key of its own, shown once. */
function OtherAppRow({ onMade }: { onMade: () => void }) {
  const [shown, setShown] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const get = async () => {
    setBusy(true);
    try {
      const { key } = await fetch("/api/auth/api-key", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: APPS.other.name }) }).then((r) => json<{ key: string }>(r));
      setShown(commandFor("other", `${window.location.origin}/api/mcp`, key));
      onMade();
    } catch (e) {
      saveFailed(msg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      <ListRow
        icon={<KeyRound />}
        title={APPS.other.name}
        wrap
        subtitle="Use the server address and an access key in another app or script."
        actions={
          !shown && (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void get()}>
              {busy ? "Creating…" : "Create key"}
            </Button>
          )
        }
      />
      {shown && (
        <div className="px-3 pb-3 sm:px-4">
          <CopyBox text={shown} />
        </div>
      )}
    </div>
  );
}

function AppIcon({ name }: { name: string }) {
  const app = (Object.keys(APPS) as AiApp[]).find((a) => APPS[a].name === name);
  const logo = app && APPS[app].logo;
  return logo ? <ProviderLogo driver={logo} className="size-4" /> : <KeyRound />;
}

/** What a row says where Install can't be done and no line to run is shown: the Mac app does the install. */
export const NEEDS_MAC_APP = "Open this page in the Creator Toolset Mac app to install it.";
/** A Mac app from before it could install: the fix is its update, never a line to run. */
export const UPDATE_MAC_APP = "Update the Creator Toolset Mac app to install from here.";

/**
 * How Install ends, from the Mac app's answer (installInMacAi: true = done, a sentence = why not, undefined = it can't).
 * A line to run in Terminal is shown only in a plain browser, where nothing can run on the computer, and never on a
 * screen that shows none (`commands` false, setup). In the Mac app the click does the work or says what to do.
 */
export function installOutcome(done: true | string | undefined, o: { macApp: boolean; commands: boolean }): "installed" | "command" | { failed: string } {
  if (done === true) return "installed";
  if (done) return { failed: done };
  if (o.macApp) return { failed: UPDATE_MAC_APP };
  return o.commands ? "command" : { failed: NEEDS_MAC_APP };
}

/** The AI apps with a row of their own on a server that is not this computer. */
export const REMOTE_APPS = ["claude", "codex"] as const;
// this browser's note of the key the Mac app installed for an app (its last four characters): the row then says
// Installed after a reload too, before the AI app has used it once
const MARK = (app: string) => `ct-own-ai-installed:${app}`;
const marked = (app: string): string | null => {
  try {
    return localStorage.getItem(MARK(app));
  } catch {
    return null;
  }
};

/**
 * One AI app on a server that is not this computer. Install makes the app a key of its own, then the Mac app adds the
 * server to that app on this Mac; a Mac app too old for that says to update it. Only in a plain browser, where nothing
 * can run on the computer, the same click shows the line to run in Terminal (the key is in it, shown this once); the
 * row says Installed once the app has used its key.
 */
export function RemoteAppRow({ app, aiKey, onDone, onDisconnect, commands = true }: {
  app: (typeof REMOTE_APPS)[number];
  aiKey?: AiKeyInfo;
  onDone: () => void;
  onDisconnect: (id: string) => Promise<unknown>;
  /** false on a screen that never shows a line to run (setup): where the install can't be done from here, the row says so */
  commands?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [command, setCommand] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [byMac, setByMac] = useState<string | null>(() => marked(app));
  const installed = !!aiKey && (!!aiKey.usedAt || byMac === aiKey.last4);

  const install = async () => {
    setBusy(true);
    setFailed(null);
    try {
      // no Mac app in this window and no line to show: nothing can be done here, so no key is made for it
      if (!commands && !thisMacBridge()) return setFailed(NEEDS_MAC_APP);
      const { key } = await fetch("/api/auth/api-key", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: APPS[app].name }) }).then((r) => json<{ key: string }>(r));
      const end = installOutcome(await installInMacAi(app, key), { macApp: !!thisMacBridge(), commands });
      if (end === "installed") {
        setCommand(null);
        setByMac(key.slice(-4));
        try {
          localStorage.setItem(MARK(app), key.slice(-4));
        } catch {
          /* private mode: the row says Installed until the page is closed */
        }
      } else if (end === "command") setCommand(commandFor(app, `${window.location.origin}/api/mcp`, key));
      else setFailed(end.failed);
    } catch (e) {
      setFailed(msg(e));
    } finally {
      setBusy(false);
      onDone();
    }
  };

  return (
    <div>
      <ListRow
        icon={<ProviderLogo driver={app} className="size-4" />}
        title={APPS[app].name}
        subtitle={installed && aiKey ? usedText(aiKey) : command ? `Run this in Terminal, then open a new ${APPS[app].name} window.` : undefined}
        status={failed ? <Status tone="broken">{failed}</Status> : undefined}
        actions={
          installed && aiKey ? (
            <>
              <InUse>Installed</InUse>
              <DisconnectMenu k={aiKey} onDisconnect={onDisconnect} />
            </>
          ) : (
            !command && (
              <Button size="sm" disabled={busy} onClick={() => void install()}>
                {busy ? "Installing…" : failed ? "Retry" : "Install"}
              </Button>
            )
          )
        }
      />
      {command && !installed && (
        <div className="px-3 pb-3 sm:px-4">
          <CopyBox text={command} />
        </div>
      )}
    </div>
  );
}
