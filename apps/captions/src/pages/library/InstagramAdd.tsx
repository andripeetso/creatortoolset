import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { FormDialog, InUse, Status } from "@/components/settings/ui";
import { inputCls } from "@/components/settings/helpers";
import { bodyOf } from "@/lib/body";
import { confirmDialog } from "@/lib/dialogs";

/** The person's own Instagram sign-in (api/library/instagram-add.ts). */
interface Login {
  allowed: boolean;
  chrome: boolean;
  signedIn: boolean;
  signingIn: boolean;
  error: string | null;
}

async function call<T>(url: string, method = "GET", body?: unknown): Promise<T> {
  const r = await fetch(url, { method, ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}) });
  const b = (await bodyOf(r)) as T & { error?: string };
  if (!r.ok) throw new Error(b.error ?? `Could not reach the server (${r.status})`);
  return b;
}

const LOGIN = "/api/library/instagram/login";

/** What the sign-in allows, and what it risks (owner, 2026-11-23: "information there" and a second confirm). */
export const ABOUT = [
  "Adds a post or reel to the Media Library by its link: each of its videos and photos.",
  "Reads an own account with no Meta sign-in in the Content Analyzer: its posts and its Reels tab.",
  "With no Apify key, the Content Analyzer reads posts, comments, counts and other accounts through it too.",
  "Each read goes out as this account, one at a time, a few seconds apart.",
  "Only the account's session cookie is kept on the server, never its password; Disconnect removes it.",
];
export const RISK =
  "Instagram's terms forbid automated reading: it may ask the account to confirm it is you, limit it or lock it, and other accounts used from the same connection can be affected too. The account signed in here carries that risk, so use a second account, never your main or business one.";
/** Signed in: the risk stays on screen in one line. */
export const RISK_SHORT = "Reads go out as this account; Instagram may limit or lock it.";

/** Media Library → Add from Instagram: a post or reel by its link, read with the person's own Instagram account. */
export function InstagramAdd({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const [login, setLogin] = useState<Login | null>(null);
  const [link, setLink] = useState("");
  const [cookies, setCookies] = useState("");
  const [useCookiePaste, setUseCookiePaste] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let live = true;
    const load = () => call<Login>(LOGIN).then((l) => live && setLogin(l)).catch((e: unknown) => live && setError(String((e as Error).message)));
    void load();
    // the sign-in happens in Chrome: follow it until the window closes
    const t = login?.signingIn ? setInterval(load, 2000) : undefined;
    return () => {
      live = false;
      if (t) clearInterval(t);
    };
  }, [open, login?.signingIn]);

  const pastingCookie = !login?.chrome || useCookiePaste;

  const signIn = async () => {
    if (pastingCookie && !cookies.trim()) {
      setError("Paste the Instagram sessionid cookie first");
      return;
    }
    const ok = await confirmDialog({ title: "Sign in to Instagram?", body: RISK, ok: "Sign in", danger: true });
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      const next = await call<Login>(LOGIN, "POST", pastingCookie ? { cookies: cookies.trim() } : undefined);
      setLogin((was) => ({ ...was!, ...next }));
      if (next.signedIn) setCookies("");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const disconnect = () => call<Login>(LOGIN, "DELETE").then((l) => setLogin((was) => ({ ...was!, ...l }))).catch((e: unknown) => setError((e as Error).message));

  const add = async () => {
    if (!login?.signedIn) return signIn();
    setBusy(true);
    setError(null);
    try {
      const r = await call<{ added: { name: string }[] }>("/api/library/instagram/add", "POST", { link });
      toast.success(r.added.length === 1 ? `Added ${r.added[0]!.name}` : `Added ${r.added.length} files`);
      setLink("");
      onOpenChange(false);
    } catch (e) {
      setError((e as Error).message);
      // a sign-out Instagram made shows as Sign in again
      void call<Login>(LOGIN).then(setLogin).catch(() => {});
    } finally {
      setBusy(false);
    }
  };

  const ready = !!login?.allowed && (login.signedIn || login.chrome || !!cookies.trim());
  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Add from Instagram"
      description="Reads the post with a connected Instagram account; use a second account to keep your main one safe."
      submitLabel={login?.signedIn ? "Add" : login?.signingIn ? "Signing in" : "Sign in"}
      onSubmit={add}
      busy={busy}
      submitDisabled={!ready || !!login?.signingIn}
      error={error ?? login?.error ?? (login && !login.allowed ? "Sign in with a write-enabled account to add from Instagram" : null)}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm">Instagram account</span>
        {login?.signedIn ? (
          <span className="flex items-center gap-2">
            <InUse>Signed in</InUse>
            <Button type="button" variant="ghost" size="sm" onClick={() => void disconnect()}>
              Disconnect
            </Button>
          </span>
        ) : (
          <Status tone="attention">{login?.signingIn ? "Signing in in Chrome" : "Not signed in"}</Status>
        )}
      </div>
      {!login?.signedIn && (
        <div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/5 p-3 text-xs text-muted-foreground">
          <ul className="list-disc space-y-1 pl-4">
            {ABOUT.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
          <p className="font-medium text-foreground">{RISK}</p>
        </div>
      )}
      {!login?.signedIn && login?.allowed && (
        <div className="space-y-2 text-sm">
          {pastingCookie && (
            <label className="block space-y-1">
              <span className="block">Session cookie</span>
              <input
                className={`${inputCls} w-full font-mono text-xs`}
                type="password"
                placeholder="Paste sessionid, Cookie header, or exported JSON/cookies.txt"
                value={cookies}
                onChange={(e) => setCookies(e.target.value)}
                autoComplete="off"
              />
            </label>
          )}
          {login.chrome && (
            <button
              type="button"
              className="text-xs text-muted-foreground underline hover:text-foreground"
              onClick={() => {
                setUseCookiePaste((v) => !v);
                setError(null);
              }}
            >
              {useCookiePaste ? "Sign in with Chrome on this Mac instead" : "Paste a session cookie instead"}
            </button>
          )}
        </div>
      )}
      {login?.signedIn && <p className="text-xs text-amber-700 dark:text-amber-400">{RISK_SHORT}</p>}
      {login?.signedIn && (
        <label className="block space-y-1 text-sm">
          <span className="block">Link</span>
          <input className={`${inputCls} w-full`} type="url" required value={link} onChange={(e) => setLink(e.target.value)} autoFocus />
        </label>
      )}
    </FormDialog>
  );
}
