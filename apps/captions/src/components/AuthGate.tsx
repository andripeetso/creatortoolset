import { useEffect, useRef, useState } from "react";
import { useLocation } from "react-router";
import { ExternalLink, Lock, UserRound } from "lucide-react";
import { ToolsetLogo } from "@/components/HomeLink";
import { hasTeam, returnTo, useAuth, type Me, type ServerKind } from "@/lib/auth";
import { useWorkspace } from "@/lib/workspace";
import { macSignsWindowIn } from "@/lib/mac-window-sign-in";
import { JoinPage } from "@/pages/JoinPage";
import { joinToken } from "@/lib/workspaces";
import { siteFrameFor } from "@/lib/plugin";
import { CodeStep } from "@/components/SignInCode";
import { PROVIDER_NAME, ProviderMark, SIGN_IN_BUTTON } from "@/components/ProviderMark";
import { postToApp } from "@/lib/mac-record";
import { webPlugins } from "@/plugins.gen";

const PUBLIC_UUID =
  "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** Share links: /clips/<uuid> is viewable without an account. */
export function isPublicClipPath(pathname: string): boolean {
  return new RegExp(`^/clips/${PUBLIC_UUID}/?$`, "i").test(pathname);
}

/** Published documents: /documents/<uuid>. Drafts 404 at the API. */
export function isPublicDocumentPath(pathname: string): boolean {
  return new RegExp(`^/documents/${PUBLIC_UUID}/?$`, "i").test(pathname);
}

/** Media Library share links: /library/s/<token>, viewable without an account. */
export function isPublicLibraryPath(pathname: string): boolean {
  return /^\/library\/s\/[A-Za-z0-9_-]{22}\/?$/.test(pathname);
}

/** A shared Video Notes folder: /clips/f/<token>, viewable without an account. */
export function isPublicClipFolderPath(pathname: string): boolean {
  return /^\/clips\/f\/[A-Za-z0-9_-]{22}\/?$/.test(pathname);
}

export function isPublicSharePath(pathname: string): boolean {
  return isPublicClipPath(pathname) || isPublicClipFolderPath(pathname) || isPublicDocumentPath(pathname);
}

/** Review share links: /r/<token>, and a project's /rp/<token>[/<video>];
 *  Content Workshop share links, /ws/<token>
 *  (a freelancer opens it with no account). Kept out of isPublicSharePath so
 *  the light/dark share theme never touches these (always dark) screens. */
export function isPublicReviewPath(pathname: string): boolean {
  return new RegExp(`^/(?:r/${PUBLIC_UUID}|rp/${PUBLIC_UUID}(?:/${PUBLIC_UUID})?|fs/${PUBLIC_UUID}|ws/${PUBLIC_UUID})/?$`, "i").test(pathname);
}

export type SignInProvider = "apple" | "google" | "github";
export type SignInProviders = Record<SignInProvider, boolean> & { /** false: this server takes no passwords */ password?: boolean };

/**
 * An AI app connecting by sign-in (api/oauth.ts) sends the person here first, with its Allow page as ?next=: the
 * app's name rides in its client id (base64url JSON, `n`), so the screen can say what the sign-in is for.
 */
export function connectingApp(search = typeof window === "undefined" ? "" : window.location.search): string | null {
  const next = new URLSearchParams(search).get("next") ?? "";
  if (!next.startsWith("/oauth/authorize?")) return null;
  try {
    const id = new URLSearchParams(next.slice(next.indexOf("?") + 1)).get("client_id") ?? "";
    const n = (JSON.parse(atob(id.split(".")[0]!.replace(/-/g, "+").replace(/_/g, "/"))) as { n?: unknown }).n;
    return typeof n === "string" && n.trim() ? n.trim().slice(0, 60) : "an AI app";
  } catch {
    return "an AI app";
  }
}

/** The page this login screen stands in for, to come back to after the provider (an error from a try before is dropped). */
function backHere(): string {
  if (typeof window === "undefined") return "/";
  const q = new URLSearchParams(window.location.search);
  q.delete("error");
  const s = q.toString();
  return window.location.pathname + (s ? `?${s}` : "");
}

/** Deep link that opens this exact server and route in the Mac app (apps/mac openLink). */
export function openInAppHref(origin: string, pathname: string, search = "", hash = ""): string {
  const q = new URLSearchParams(search);
  q.delete("error");
  const s = q.toString();
  const here = `${origin}${pathname}${s ? `?${s}` : ""}${hash}`;
  const back = returnTo(search, origin);
  const target = back && new URL(back).origin === origin ? back : here;
  return `creatortoolset://open?link=${encodeURIComponent(target)}`;
}

const OPEN_IN_APP_KEY = "ct-open-in-app";
function readOpenInApp(): boolean {
  try {
    return localStorage.getItem(OPEN_IN_APP_KEY) === "1";
  } catch {
    return false;
  }
}
function writeOpenInApp(on: boolean) {
  try {
    if (on) localStorage.setItem(OPEN_IN_APP_KEY, "1");
    else localStorage.removeItem(OPEN_IN_APP_KEY);
  } catch {
    /* storage off */
  }
}

/** A desktop Mac browser (the only browser with a Creator Toolset app that handles creatortoolset://open). */
export const onMacBrowser = () =>
  typeof navigator !== "undefined" &&
  /Macintosh|Mac OS X/.test(navigator.userAgent) &&
  (navigator.maxTouchPoints ?? 0) <= 1;

/** One "Continue with …" button per provider this server offers (api/sign-in.ts, GET /api/account/providers), as on setup's sign-in card. */
export function ProviderButtons({ providers, onSelect }: { providers: SignInProviders; onSelect?: () => void }) {
  return (
    <>
      {(Object.keys(PROVIDER_NAME) as SignInProvider[])
        .filter((p) => providers[p] === true)
        .map((p) => (
          <a
            key={p}
            href={`/api/account/login/${p}?for=site&next=${encodeURIComponent(backHere())}`}
            onClick={onSelect}
            className={SIGN_IN_BUTTON}
          >
            <ProviderMark provider={p} className="size-4 shrink-0" />
            <span>Continue with {PROVIDER_NAME[p]}</span>
          </a>
        ))}
    </>
  );
}

/** The last answer from /api/auth/check, kept on this device. Under the local-cache prefix, so sign-out clears it. */
const SNAP_KEY = "ct-swr:auth";
type Snap = { required: boolean; user: Me | null; kind?: ServerKind; viewedBy: string | null };
function readSnap(): Snap | null {
  try {
    const v = JSON.parse(localStorage.getItem(SNAP_KEY) ?? "null");
    return v && typeof v === "object" && v.user ? (v as Snap) : null;
  } catch {
    return null;
  }
}
function writeSnap(s: Snap | null) {
  try {
    if (s) localStorage.setItem(SNAP_KEY, JSON.stringify(s));
    else localStorage.removeItem(SNAP_KEY);
  } catch {
    /* storage off: the check decides on its own */
  }
}

// Before the first render: a returning account's last sign-in, so the app paints on its first frame. The check below
// confirms it, and a server that disagrees sends the page to sign-in.
const snap = readSnap();
if (snap) useAuth.getState().setAuth(snap.required, snap.user, { kind: snap.kind ?? "mac", viewedBy: snap.viewedBy });

/**
 * Blocks the app behind an account login when the server has
 * APP_SECRET set (public hosting). Renders children immediately when
 * auth is not required (local use). Public clip share URLs skip the
 * login screen so a pasted clip or published document just opens.
 */
export function AuthGate({ children }: { children: React.ReactNode }) {
  const { pathname, search, hash } = useLocation();
  const publicShare = isPublicSharePath(pathname) || isPublicReviewPath(pathname) || isPublicLibraryPath(pathname);
  const [state, setState] = useState<"checking" | "login" | "link" | "ok">(snap ? "ok" : "checking");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  // the sign-in buttons this server offers (null until read); the password form sits behind "Use a password instead"
  const [providers, setProviders] = useState<SignInProviders | null>(null);
  const [usePassword, setUsePassword] = useState(false);
  // a failed sign-in comes back to /login?error=…
  const [error, setError] = useState(() => new URLSearchParams(window.location.search).get("error") ?? "");
  // a team that signs in with Google / Apple: the providers this account must link first (auth.ts ruleFor)
  const [mustLink, setMustLink] = useState<SignInProvider[]>([]);
  // the password was right and the sign-in code comes next (api/auth.ts codeStep): its one-time step token
  const [step, setStep] = useState<{ token: string; setup: boolean } | null>(null);
  const setAuth = useAuth((s) => s.setAuth);
  const team = useAuth((s) => hasTeam(s.kind));
  // /join/<token> is an invite to a team: a Server or Cloud only (elsewhere the path is just an unknown page)
  const invite = joinToken(pathname);
  const connecting = connectingApp(search);
  const appHref = openInAppHref(window.location.origin, pathname, search, hash);
  const autoOpened = useRef<string | null>(null);

  useEffect(() => {
    fetch("/api/auth/check")
      .then((r) => r.json())
      .then(async (d: { required: boolean; authed: boolean; user: Me | null; kind?: ServerKind; viewedBy?: string | null; mustLink?: SignInProvider[] | null }) => {
        // the Mac app signs its window in through its own account where the server takes that: no sign-in page then
        if (d.required && !d.authed && !publicShare && (await macSignsWindowIn())) {
          window.location.reload();
          return;
        }
        // Signed in with an account and sent here to sign in (?next=): go back.
        const back = returnTo(window.location.search, window.location.origin);
        if (back && d.authed) {
          window.location.replace(back);
          return;
        }
        // a re-check with the same answer leaves the store alone (a new `me` object would re-run the loads keyed on it)
        const next: Snap = { required: d.required, user: d.user, kind: d.kind ?? "mac", viewedBy: d.viewedBy ?? null };
        const cur = useAuth.getState();
        if (cur.required !== next.required || cur.kind !== next.kind || cur.viewedBy !== next.viewedBy || JSON.stringify(cur.me) !== JSON.stringify(next.user))
          setAuth(next.required, next.user, { kind: next.kind ?? "mac", viewedBy: next.viewedBy });
        writeSnap(d.user ? next : null);
        // the projects follow the account (App.tsx WorkspaceSync)
        if (!d.user) useWorkspace.getState().reset();
        setMustLink(d.mustLink ?? []);
        setState(
          d.required && !d.authed && !publicShare
            ? "login"
            : d.mustLink?.length && !publicShare
              ? "link"
              : "ok",
        );
      })
      .catch(() => setState("ok")); // server unreachable — let the app surface it
  }, [setAuth, pathname, publicShare]);

  const needProviders = state === "login" || (state !== "checking" && !!invite && team);
  useEffect(() => {
    if (!needProviders) return;
    const request = new AbortController();
    // only a server that mounts the route answers ok; elsewhere the account gate's 401 must not read as providers
    fetch("/api/account/providers?login=1", { signal: request.signal })
      .then((r) => (r.ok ? (r.json() as Promise<SignInProviders>) : Promise.reject(new Error(String(r.status)))))
      .then((result) => {
        if (!request.signal.aborted) setProviders(result);
      })
      .catch(() => {
        if (!request.signal.aborted) setProviders({ apple: false, google: false, github: false });
      });
    return () => request.abort();
  }, [needProviders]);

  // a plug-in's product site on its own host (the hosted front page): shown signed in or not
  const site = siteFrameFor(window.location.hostname, pathname, window.location.search, webPlugins);
  const hasSite = !!site;

  // Note: browsers block silent detection of custom URL schemes, so auto-open runs once the person has clicked "Open in Creator Toolset" in this browser
  useEffect(() => {
    if (state !== "login" || hasSite || publicShare || (invite && team) || inMacApp() || !onMacBrowser() || connecting || !readOpenInApp()) return;
    if (autoOpened.current === appHref) return;
    autoOpened.current = appHref;
    window.location.assign(appHref);
  }, [state, hasSite, publicShare, invite, team, connecting, appHref]);

  if (site) return <>{site.element}</>;
  if (state === "checking") return <div className="h-screen bg-background" />;
  if (invite && team) return <JoinPage key={invite} token={invite} providers={providers} />;
  if (state === "ok") return <>{children}</>;
  if (state === "link") {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-3 bg-zinc-950 px-4 text-center text-zinc-200">
        <p className="max-w-sm text-sm">
          Your team signs in with {mustLink.map((p) => PROVIDER_NAME[p]).join(" or ")}.
        </p>
        {mustLink.map((p) => (
          <a key={p} href={`/api/account/login/${p}?for=link`} className="w-72 rounded-lg bg-violet-600 py-2 text-sm font-medium text-white hover:bg-violet-500">
            Link {PROVIDER_NAME[p]}
          </a>
        ))}
      </div>
    );
  }
  if (publicShare) return <>{children}</>;

  const anyProvider = !!providers && (["apple", "google", "github"] as const).some((p) => providers[p]);
  const passwords = providers?.password !== false;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    writeOpenInApp(false);
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      const d = await res.json().catch(() => ({}));
      if (res.ok) signedIn(d.user ?? null);
      else if (typeof d.step === "string") setStep({ token: d.step, setup: d.code === "CODE_SETUP" });
      else {
        setError(d.error || "Sign-in failed");
      }
    } catch {
      setError("Could not reach the server");
    } finally {
      setBusy(false);
    }
  };

  function signedIn(user: Me | null) {
    const back = returnTo(window.location.search, window.location.origin);
    if (back) {
      window.location.replace(back);
      return;
    }
    setAuth(true, user);
    writeSnap(user ? { required: true, user, kind: useAuth.getState().kind, viewedBy: null } : null);
    setStep(null);
    setState("ok");
  }

  const expired = (message: string) => {
    setStep(null);
    setError(message);
  };
  if (step) return <CodeStep step={step.token} setup={step.setup} onDone={signedIn} onExpired={expired} />;

  return (
    <div className="flex h-screen flex-col items-center justify-center bg-background px-4 text-foreground">
      <section aria-label="Sign in" className="w-full max-w-[400px] space-y-6 rounded-2xl border border-border bg-card p-8 shadow-lg shadow-black/10">
      <div className="flex items-center gap-3">
        <ToolsetLogo className="h-10 w-10" />
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{connecting ? `Sign in to connect ${connecting}` : "Sign in to Creator Toolset"}</h1>
          <p className="text-sm text-muted-foreground">{window.location.host}</p>
        </div>
      </div>
      {error && <p className="text-xs text-destructive">{error}</p>}
      {providers && (
        <div className="flex flex-col gap-2">
          <ProviderButtons providers={providers} onSelect={() => writeOpenInApp(false)} />
          {anyProvider && passwords && !usePassword && (
            <button type="button" onClick={() => setUsePassword(true)} className="py-1 text-xs text-muted-foreground hover:text-foreground">
              Use a password instead
            </button>
          )}
        </div>
      )}
      {providers && passwords && (!anyProvider || usePassword) && (
      <form onSubmit={submit} className="flex flex-col gap-2">
        <label htmlFor="login-username" className="text-sm font-medium">Username</label>
        <div className="flex items-center gap-2 rounded-lg border border-border bg-background px-3 py-2 focus-within:border-[var(--tint)]">
          <UserRound className="h-4 w-4 shrink-0 text-muted-foreground" />
          <input
            autoFocus
            autoCapitalize="none"
            autoComplete="username"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            id="login-username"
            className="w-full bg-transparent text-base outline-none sm:text-sm"
          />
        </div>
        <label htmlFor="login-password" className="mt-2 text-sm font-medium">Password</label>
        <div className="flex items-center gap-2 rounded-lg border border-border bg-background px-3 py-2 focus-within:border-[var(--tint)]">
          <Lock className="h-4 w-4 shrink-0 text-muted-foreground" />
          <input
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            id="login-password"
            className="w-full bg-transparent text-base outline-none sm:text-sm"
          />
        </div>
        <button
          type="submit"
          disabled={busy || !username || !password}
          className="h-10 rounded-lg bg-primary text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          {busy ? "Checking…" : "Sign in"}
        </button>
      </form>
      )}
      {!inMacApp() && onMacBrowser() && !connecting && (
        <div className="border-t border-border pt-4">
          <a href={appHref} onClick={() => writeOpenInApp(true)} className={SIGN_IN_BUTTON}>
            <ExternalLink className="size-4 shrink-0" />
            <span>Open in Creator Toolset</span>
          </a>
        </div>
      )}
      </section>
      {/* in the Mac app, on another server: back to the one on this Mac, which needs no sign-in (Shell.swift select) */}
      {inMacApp() && team && (
        <button type="button" onClick={() => postToApp("thismac-select:this-mac")} className="mt-4 text-xs text-muted-foreground hover:text-foreground">
          Open This Mac
        </button>
      )}
    </div>
  );
}

/** Inside the Mac app (it sets <html data-mac-this-mac>, as ThisMacSection's hasThisMac reads it). */
const inMacApp = () => document.documentElement.dataset.macThisMac === "1";
