import { useEffect, useState } from "react";
import { AtSign, Lock, UserRound } from "lucide-react";
import { ToolsetLogo } from "@/components/HomeLink";
import { ProviderButtons, onMacBrowser, type SignInProvider, type SignInProviders } from "@/components/AuthGate";
import { PROVIDER_NAME, SIGN_IN_BUTTON } from "@/components/ProviderMark";
import type { InviteInfo } from "@contracts/workspaces";
import { inviteInfo, joinWithInvite } from "@/lib/workspaces";
import { DOWNLOAD_URL } from "@/lib/setup";

/**
 * /join/<token>: an invite to a team (Settings → Team; hosted servers only). Signed in: join with that account. Else
 * continue with Google, Apple or GitHub (a first sign-in from here makes the account and joins, api/sign-in.ts finish),
 * or make an account with a username and password. Joined, and whenever a member opens the link again, it says so and
 * leads on. In a Mac browser it also offers the Mac app: creatortoolset://join?link=<this page> adds this server there,
 * makes it the one the window opens and opens this page in it (apps/mac inviteLink).
 */
// the Mac app marks every page it opens (apps/mac TitleBar.swift)
const inMacApp = typeof document !== "undefined" && document.documentElement.dataset.macLocalFiles !== undefined;

export function JoinPage({ token, providers }: { token: string; providers: SignInProviders | null }) {
  const [info, setInfo] = useState<InviteInfo | null>(null);
  const [usePassword, setUsePassword] = useState(false);
  // a failed Google, Apple or GitHub sign-in comes back here with ?error=…
  const [error, setError] = useState(() => new URLSearchParams(window.location.search).get("error") ?? "");
  const [name, setName] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let current = true;
    inviteInfo(token).then(
      (value) => { if (current) setInfo(value); },
      (e: unknown) => { if (current) setError(e instanceof Error ? e.message : String(e)); },
    );
    return () => { current = false; };
  }, [token]);

  const join = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    setError("");
    try {
      await joinWithInvite(token, info?.signedInAs ? undefined : { name, username, password });
      const now = await inviteInfo(token).catch(() => null);
      // not signed in yet (a server that asks for a sign-in code): its login screen goes on from here
      if (!now?.member) return window.location.replace("/");
      setInfo(now);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    setBusy(false);
  };

  const field = "flex items-center gap-2 rounded-lg border border-border bg-background px-3 py-2 focus-within:border-[var(--tint)]";
  const input = "w-full bg-transparent text-base outline-none placeholder:text-muted-foreground sm:text-sm";
  const button = "flex h-10 w-full items-center justify-center rounded-lg bg-primary text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50";
  const quiet = "py-1 text-center text-xs text-muted-foreground hover:text-foreground";

  // the team's own rule (Settings → Team) narrows the buttons, and takes the password form away
  const rule = info?.signInWith;
  const shown = providers && (Object.fromEntries((["apple", "google", "github"] as SignInProvider[]).map((p) => [p, providers[p] && (!rule || rule.includes(p))])) as SignInProviders);
  const anyProvider = !!shown && (shown.apple || shown.google || shown.github);
  const passwords = !rule && providers?.password === true;
  const required = rule?.filter((p) => !anyProvider || shown?.[p]).map((p) => PROVIDER_NAME[p]).join(" or ");

  const target = info ? (info.target ?? info.workspace) : "";
  const closed = !!info && !info.member && (info.used || info.expired);
  const open = !!info && !info.member && !closed;
  const signIn = info && !info.member && !info.signedInAs && (open || info.used);
  const linkSignIn = open && info.needsLink;
  const title = !info ? "Creator Toolset"
    : info.missingWorkspaces ? "You're on the team"
    : info.member ? `You're in ${target}`
    : info.used ? "This invite was already used"
    : info.expired ? "This invite has expired"
    : `Join ${target}`;
  const appLink = `creatortoolset://join?link=${encodeURIComponent(window.location.origin + window.location.pathname)}`;
  const offerApp = !inMacApp && onMacBrowser();

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-background px-4 py-8 text-foreground">
      {!info && !error ? (
        <p className="text-sm text-muted-foreground">Checking the invite…</p>
      ) : (
        <section aria-label="Invite" className="flex w-full max-w-[400px] flex-col gap-4 rounded-2xl border border-border bg-card p-8 shadow-lg shadow-black/10">
          <div className="flex items-center gap-3">
            <ToolsetLogo className="h-10 w-10 shrink-0" />
            <div className="min-w-0">
              <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
              {info && <p className="text-sm text-muted-foreground">{target === info.server ? `${info.invitedBy} invited you` : `${info.invitedBy} invited you · ${info.server}`}</p>}
            </div>
          </div>
          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}

          {info?.member && (
            <>
              {info.missingWorkspaces && (
                <p className="text-sm">Ask {info.invitedBy} to give you access to {info.missingWorkspaces} in Settings → Team.</p>
              )}
              {offerApp ? (
                <>
                  <p className="text-sm text-muted-foreground">You work in the Mac app. A browser is for viewing.</p>
                  <a href={appLink} className={button}>
                    Open in the app
                  </a>
                  <a href={DOWNLOAD_URL} className={SIGN_IN_BUTTON}>
                    Download the app
                  </a>
                  <a href="/" className={quiet}>
                    Continue in the browser
                  </a>
                </>
              ) : (
                <a href="/" className={button}>
                  Open Creator Toolset
                </a>
              )}
            </>
          )}

          {closed && (
            <p className="text-sm text-muted-foreground">
              {info.used && !info.signedInAs ? `If you joined with it, sign in. Otherwise ask ${info.invitedBy} for a new one.` : `Ask ${info.invitedBy} for a new one.`}
            </p>
          )}

          {(signIn || linkSignIn) && providers && !anyProvider && !passwords && (
            <p role="alert" className="text-sm">
              {required ? `This team requires ${required}, which is unavailable on this server.` : "Sign-in options are unavailable."} Try again or contact {info.invitedBy}.
            </p>
          )}
          {linkSignIn && anyProvider && (
            <p className="text-sm">
              Add {required} to your account in <a href="/settings/account" className="underline">Settings → Account</a>, then reopen this invite.
            </p>
          )}
          {open && info.signedInAs && !info.needsLink && (
            <>
              <button type="button" className={button} disabled={busy} onClick={() => void join()}>
                {busy ? "Joining…" : `Join as ${info.signedInAs}`}
              </button>
              <p className="text-xs text-muted-foreground">To join with another account, sign out and open the link again.</p>
            </>
          )}

          {signIn && providers && (
            <div className="flex flex-col gap-2">
              {anyProvider && <ProviderButtons providers={shown} />}
              {open && anyProvider && passwords && !usePassword && (
                <button type="button" onClick={() => setUsePassword(true)} className={quiet}>
                  Use a password instead
                </button>
              )}
              {open && passwords && (!anyProvider || usePassword) && (
                <form onSubmit={join} className="flex flex-col gap-2">
                  <div className={field}>
                    <UserRound className="h-4 w-4 shrink-0 text-muted-foreground" />
                    <input autoFocus autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Name" aria-label="Name" className={input} />
                  </div>
                  <div className={field}>
                    <AtSign className="h-4 w-4 shrink-0 text-muted-foreground" />
                    <input autoCapitalize="none" autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="Username" aria-label="Username" className={input} />
                  </div>
                  <div className={field}>
                    <Lock className="h-4 w-4 shrink-0 text-muted-foreground" />
                    <input type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Password" aria-label="Password" className={input} />
                  </div>
                  <p className="text-xs text-muted-foreground">The password needs 10 characters or more.</p>
                  <button type="submit" className={button} disabled={busy || !name.trim() || !username || password.length < 10}>
                    {busy ? "Joining…" : "Create account and join"}
                  </button>
                </form>
              )}
              {passwords && (info.used || !anyProvider || usePassword) && (
                <a href={`/?next=${encodeURIComponent(`/join/${token}`)}`} className={quiet}>
                  Sign in with an existing account
                </a>
              )}
            </div>
          )}

          {open && offerApp && (
            <p className="border-t border-border pt-4 text-center text-xs text-muted-foreground">
              Have the Mac app?{" "}
              <a href={appLink} className="text-foreground underline-offset-2 hover:underline">
                Open the invite there
              </a>
            </p>
          )}
        </section>
      )}
    </div>
  );
}
