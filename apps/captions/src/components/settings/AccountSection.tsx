import { useEffect, useRef, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router";
import { toast } from "sonner";
import { logout, signsIn, useAuth } from "@/lib/auth";
import { useCachedLoad } from "@/lib/local-cache";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Pencil, UserRound } from "lucide-react";
import { PROVIDER_NAME, ProviderMark, type Provider } from "@/components/ProviderMark";
import { hasAccountBridge, linkedOf, useMacAccount } from "@/components/setup/AccountStep";
import { SignInCodeRow } from "@/components/SignInCode";
import { Card, EmptyRow, FormDialog, ListRow, LoadingRow, Row, RowMenu, Section } from "./ui";

const PROVIDERS: Provider[] = ["google", "apple", "github"];

const mark = (p: Provider) => (
  <span className="text-foreground">
    <ProviderMark provider={p} className="size-4" />
  </span>
);

/** Session: ends this server's sign-in. */
function ServerSession() {
  return (
    <Section title="Session">
      <Card>
        <Row id="sign-out" title="This server" control={<Button size="sm" variant="outline" onClick={() => void logout()}>Sign out</Button>} />
      </Card>
    </Section>
  );
}

/** GET /api/auth/account: the names the app shows, the sign-ins linked here (with their address and picture URL). */
interface SignIn {
  provider: Provider;
  email: string;
  name: string;
  picture: string | null;
}
interface AccountView {
  username: string;
  name: string;
  login: string;
  identities: Provider[];
  signins: SignIn[];
  picture: string | null;
}

const failure = (r: Response, d: { error?: string }) => new Error(d.error ?? `Could not save it (${r.status})`);
const JSON_HEADERS = { "Content-Type": "application/json" };

/** The allowed sign-in name (users.ts setLogin): shown only when the typed value breaks it. */
export const SIGNIN_NAME_RULE = "2–24 characters: lowercase letters, digits, - and _";
export function signInNameProblem(typed: string): string | null {
  const n = typed.trim().toLowerCase();
  return n === "" || /^[a-z0-9][a-z0-9_-]{1,23}$/.test(n) ? null : SIGNIN_NAME_RULE;
}

/**
 * The toast for a sign-in return (api/sign-in.ts redirects to /settings/account?linked=<provider> or ?signin=<message>).
 * null when the page was not opened by one of those.
 */
export function signInReturn(search: string): { tone: "success" | "error"; text: string } | null {
  const params = new URLSearchParams(search);
  const linked = params.get("linked");
  const signin = params.get("signin");
  if (signin) return { tone: "error", text: signin };
  if (linked && linked in PROVIDER_NAME) return { tone: "success", text: `${PROVIDER_NAME[linked as Provider]} sign-in added` };
  return null;
}

/**
 * The account's picture when it has one (from a linked Google or GitHub sign-in), else the initial. The picture loads
 * from its own URL; if it fails, the initial shows instead. UserMenu passes its own fallback (an icon).
 */
export function AccountAvatar({ picture, initial, className, fallback }: { picture?: string | null; initial: string; className?: string; fallback?: ReactNode }) {
  const [failed, setFailed] = useState<string | null>(null);
  if (picture && failed !== picture) {
    return <img src={picture} alt="" referrerPolicy="no-referrer" onError={() => setFailed(picture)} className={cn("shrink-0 rounded-full object-cover", className)} />;
  }
  if (fallback) return <>{fallback}</>;
  return <span className={cn("flex shrink-0 items-center justify-center rounded-full bg-muted font-medium uppercase text-muted-foreground", className)}>{initial}</span>;
}

/** `account`: the server takes the Creator Toolset account itself (an app signed in to it gets in with no second sign-in). */
type SignInApps = Record<Provider, boolean> & { account?: boolean };
const NO_SIGN_INS = Object.fromEntries(PROVIDERS.map((p) => [p, false])) as SignInApps;
/**
 * The sign-ins this server has switched on (Account links them, Team picks from them): the saved copy at once. A server
 * that does not answer has none.
 */
export function useSignInApps(): SignInApps | null {
  const { data, error } = useCachedLoad<SignInApps>("/api/account/providers", () =>
    fetch("/api/account/providers").then((r) => (r.ok ? (r.json() as Promise<SignInApps>) : NO_SIGN_INS)),
  );
  return data ?? (error ? NO_SIGN_INS : null);
}

/** Settings → Account: the name, sign-in name and password; the sign-ins (Google, Apple, GitHub); sign out of this server. */
export function AccountSection() {
  const me = useAuth((s) => s.me);
  const required = useAuth((s) => s.required);
  // a computer with no account answers 401 here ("none"): the page then says so, instead of a name that can never save
  const stored = useCachedLoad<AccountView | "none">("/api/auth/account", () =>
    fetch("/api/auth/account").then((r) => (r.status === 401 ? "none" : r.ok ? (r.json() as Promise<AccountView>) : Promise.reject(new Error(`Request failed (${r.status})`)))),
  );
  const noAccount = stored.data === "none";
  const account = stored.data === "none" ? null : stored.data;
  const setStored = stored.set;
  const setAccount = (change: (a: AccountView) => AccountView) => setStored((a) => (a && a !== "none" ? change(a) : a));
  const refresh = stored.refresh;
  const load = () => refresh().catch(() => {});
  const providers = useSignInApps();
  const [params, setParams] = useSearchParams();
  const told = useRef(false);

  // The sign-in return: api/sign-in.ts sends the browser back with ?linked=<provider> or ?signin=<message>
  useEffect(() => {
    if (told.current) return;
    const note = signInReturn(params.toString());
    if (!note) return;
    told.current = true;
    if (note.tone === "success") toast.success(note.text);
    else toast.error(note.text);
    setParams({}, { replace: true });
    void load();
    // load and setParams are stable for this one-time read
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params]);

  // a link finished in the system browser (the Mac app opens sign-ins there): coming back to the window shows it
  useEffect(() => {
    const again = () => void load();
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
    // load is stable
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!me) return <LoadingRow />;
  if (noAccount) {
    return (
      <Section title="Profile">
        <Card>
          <EmptyRow title="No account on this computer" />
        </Card>
      </Section>
    );
  }
  // everything the page shows is loaded before it is drawn, so nothing moves in after
  if (!account || !providers) return <LoadingRow />;

  const linkable = PROVIDERS.filter((p) => providers[p]);
  // a sign-in name, a password, its code and Sign out only for someone who has a password of their own: on This Mac the
  // app made the account and its password, and the person was shown neither
  const own = signsIn(required, me);
  const saved = (name: string) => {
    setAccount((a) => ({ ...a, name }));
    useAuth.getState().setAuth(required, { ...me, name: name || me.username });
  };
  const signins = account.signins.filter((x) => linkable.includes(x.provider));
  const unlink = async (p: Provider) => {
    const r = await fetch(`/api/auth/identity/${p}`, { method: "DELETE" });
    const d = (await r.json().catch(() => ({}))) as { error?: string };
    if (!r.ok) throw failure(r, d);
    await load();
  };
  // One account (owner, 2026-11-26): in the Mac app, a server that takes the Creator Toolset account shows that account
  // and no list of its own, so the same Google is never two things on one page. The account's row carries this
  // server's sign-ins too: Disconnect drops one in both places, Sign out ends both.
  const one = hasAccountBridge() && !!providers.account;

  return (
    <>
      <Section title="Profile">
        <Card>
          {/* with no name typed: the one the app calls them by (their Creator Toolset account's on This Mac), never the account's made-up one */}
          <NameRow name={account.name} username={me.name || account.username} onSaved={saved} />
          {own && <SignInNameRow login={account.login} onSaved={(login) => setAccount((a) => ({ ...a, login }))} />}
          {own && <PasswordRow />}
          {own && <SignInCodeRow />}
        </Card>
      </Section>

      {!one && <SignIns signins={signins} open={linkable.filter((p) => !account.signins.some((x) => x.provider === p))} unlink={unlink} />}
      {hasAccountBridge() && <MacAppAccount here={one ? { linked: signins.map((s) => s.provider), unlink, signOut: logout, own } : undefined} />}
      {/* one account: its Sign out ends this server's sign-in too, so MacAppAccount draws Session only while signed out */}
      {own && !one && <ServerSession />}
    </>
  );
}

const isProvider = (p: string | undefined): p is Provider => !!p && (PROVIDERS as string[]).includes(p);

/**
 * Sign-ins: how this account signs in to this server. Each one it has, with the provider's mark, who it is there and
 * Disconnect, then a row with Add for each one still open. The server lists a provider only where it runs sign-ins (GET
 * /api/account/providers: none off a hosted server), and only a listed provider's sign-in has a row, so Disconnect is
 * never offered where the server's route refuses it (api/auth.ts DELETE /identity/:provider). Nothing there and nothing
 * to add means no section at all. In the Mac app, on a server that takes the Creator Toolset account, this list is not
 * drawn: the account's own row covers it (MacAppAccount below, `here`).
 */
function SignIns({ signins, open, unlink }: { signins: SignIn[]; open: Provider[]; unlink: (p: Provider) => Promise<void> }) {
  if (!signins.length && !open.length) return null;
  return (
    <Section id="sign-in-with" title="Sign-ins">
      <Card>
        {signins.map((s) => (
          <ListRow
            key={s.provider}
            icon={mark(s.provider)}
            title={PROVIDER_NAME[s.provider]}
            subtitle={[s.name, s.email].filter(Boolean).join(" · ") || undefined}
            actions={
              <RowMenu
                label={`${PROVIDER_NAME[s.provider]} actions`}
                items={[{ label: "Disconnect", destructive: true, confirm: { title: `Disconnect ${PROVIDER_NAME[s.provider]}?`, ok: "Disconnect" }, onSelect: () => unlink(s.provider) }]}
              />
            }
          />
        ))}
        {open.map((p) => (
          <ListRow
            key={`link-${p}`}
            icon={mark(p)}
            title={PROVIDER_NAME[p]}
            actions={
              <Button size="sm" variant="outline" asChild>
                <a href={`/api/account/login/${p}?for=link`} aria-label={`Add ${PROVIDER_NAME[p]}`}>Add</a>
              </Button>
            }
          />
        ))}
      </Card>
    </Section>
  );
}

/**
 * The account row's ways in, and the ones Disconnect is offered for: `first` is the sign-in the account was made with
 * (it stays, as on the account server), `linked` the ones added to the account since, `here` the ones the server in
 * the window has for the person (one that is only there can go).
 */
export function accountWays(first: Provider | undefined, linked: Provider[], here: Provider[] = []): { ways: Provider[]; droppable: Provider[] } {
  const ways = [...new Set([first, ...linked, ...here].filter((p): p is Provider => !!p))];
  return { ways, droppable: ways.filter((p) => linked.includes(p) || (p !== first && here.includes(p))) };
}

/**
 * Creator Toolset account, in the Mac app only: the account the app itself is signed in to. One row whatever its state:
 * signed out, "Not signed in" and a button for each sign-in the app offers; signed in, who it is (their name over their
 * address) with Sign out, then one row per sign-in: Disconnect for one that can go, Add for one it has not. Nothing to show (no
 * account server, none offered) means no section.
 *
 * `here`: the server in the window takes this account, so this row is its only account section. The ways in then
 * count the sign-ins that server has for the person too; Disconnect drops one from the server first (its refusal
 * stops there) and then from the account, and Sign out signs the app out and then ends the window's sign-in, in that
 * order, so the sign-in page that follows does not sign the window straight back in through the account.
 */
function MacAppAccount({ here }: { here?: { linked: Provider[]; unlink: (p: Provider) => Promise<void>; signOut: () => Promise<void>; own: boolean } }) {
  const mac = useMacAccount({ first: "offered" });
  const macIn = mac.account.state === "signedIn" ? mac.account : null;
  const linked = linkedOf(mac.account).map((l) => l.provider);
  // a sign-in from here that failed says so once (the sheet being closed is nothing to report)
  const failed =
    mac.problem ??
    (mac.account.state === "error" ? mac.account.message || "Could not sign in. Try again." : mac.account.state === "unreachable" ? "Could not reach the account server. Try again." : null);
  useEffect(() => {
    if (failed) toast.error(failed);
  }, [failed]);
  // signed out of the account (or an older Mac app), the account row has no Sign out: the server's own stays reachable
  const session = here?.own && !macIn ? <ServerSession /> : null;
  if (!macIn && !mac.providers.length) return session;
  const first = macIn && isProvider(macIn.provider) ? macIn.provider : undefined;
  const { ways, droppable } = accountWays(first, linked, here?.linked);
  const unlink = async (p: Provider) => {
    if (here?.linked.includes(p)) await here.unlink(p);
    if (linked.includes(p)) await mac.unlink(p);
  };
  const signOut = async () => {
    await mac.signOut();
    await here?.signOut();
  };
  // signed in: the account on its own row with Sign out, then each sign-in on a row of its own (never all on one line)
  return (
    <>
      <Section id="mac-account" title="Creator Toolset account">
        <Card>
          <ListRow
            icon={<span className="text-foreground"><UserRound className="size-4" /></span>}
            title={macIn ? macIn.name || macIn.email || "Signed in" : "Not signed in"}
            subtitle={macIn && macIn.name ? macIn.email || undefined : undefined}
            actions={
              macIn ? (
                <Button size="sm" variant="outline" onClick={() => void signOut()}>Sign out</Button>
              ) : (
                <span className="flex items-center gap-1.5">
                  {mac.providers.map((p) => (
                    <Button key={p} size="sm" variant="outline" disabled={!!mac.busy} aria-label={`Sign in with ${PROVIDER_NAME[p]}`} onClick={() => mac.signIn(p)}>
                      <ProviderMark provider={p} className="size-3.5" />
                      {mac.busy === p ? "Signing in…" : PROVIDER_NAME[p]}
                    </Button>
                  ))}
                </span>
              )
            }
          />
          {macIn &&
            ways.map((p) => (
              <ListRow
                key={p}
                icon={mark(p)}
                title={PROVIDER_NAME[p]}
                actions={
                  droppable.includes(p) ? (
                    <RowMenu
                      label={`${PROVIDER_NAME[p]} actions`}
                      items={[{ label: "Disconnect", destructive: true, confirm: { title: `Disconnect ${PROVIDER_NAME[p]}?`, ok: "Disconnect" }, onSelect: () => unlink(p) }]}
                    />
                  ) : undefined
                }
              />
            ))}
          {macIn &&
            mac.providers
              .filter((p) => !ways.includes(p))
              .map((p) => (
                <ListRow
                  key={`add-${p}`}
                  icon={mark(p)}
                  title={PROVIDER_NAME[p]}
                  actions={
                    <Button size="sm" variant="outline" aria-label={`Add ${PROVIDER_NAME[p]}`} onClick={() => mac.link(p)}>
                      Add
                    </Button>
                  }
                />
              ))}
        </Card>
      </Section>
      {session}
    </>
  );
}

/** Keep the value visible beside its edit action. */
function Value({ text, label, onChange }: { text: string; label: string; onChange: () => void }) {
  return (
    <div className="flex min-w-0 items-center gap-3">
      <span className="min-w-0 truncate text-sm text-muted-foreground">{text}</span>
      <Button size="icon-sm" variant="ghost" title={label} aria-label={label} onClick={onChange}>
        <Pencil aria-hidden />
      </Button>
    </div>
  );
}

/** The name the app calls the person. Edited in place. */
function NameRow({ name, username, onSaved }: { name: string; username: string; onSaved: (name: string) => void }) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState(name);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch("/api/auth/account", { method: "PATCH", headers: JSON_HEADERS, body: JSON.stringify({ name: value }) });
      const d = (await r.json().catch(() => ({}))) as { error?: string };
      if (!r.ok) throw failure(r, d);
      onSaved(value.trim());
      setOpen(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save it");
    } finally {
      setBusy(false);
    }
  };
  return <Row id="name" title="Name" control={open ? (
    <form onSubmit={e => { e.preventDefault(); void save(); }} className="space-y-2">
      <Input aria-label="Name" value={value} disabled={busy} maxLength={60} placeholder={username} onChange={e => setValue(e.target.value)} autoFocus />
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setOpen(false)}>Cancel</Button>
        <Button type="submit" size="sm" disabled={busy}>{busy ? "Saving…" : "Save"}</Button>
      </div>
    </form>
  ) : <Value text={name || username} label="Change name" onChange={() => {
    setValue(name); setError(null); setOpen(true);
  }} />} />;
}

/**
 * The name typed at sign-in (PATCH /api/account-profile). The username stays the id. The
 * current password is asked, as the password change asks it; the server checks it and changes nothing when it is wrong.
 */
function SignInNameRow({ login, onSaved }: { login: string; onSaved: (login: string) => void }) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const problem = signInNameProblem(value);
  const save = async () => {
    // the field is marked and says why under it
    if (problem) return;
    setBusy(true);
    setError(null);
    try {
      const r = await fetch("/api/account-profile", { method: "PATCH", headers: JSON_HEADERS, body: JSON.stringify({ login: value.trim().toLowerCase(), password }) });
      const d = (await r.json().catch(() => ({}))) as { error?: string; login?: string };
      if (!r.ok) throw failure(r, d);
      onSaved(d.login ?? value.trim().toLowerCase());
      setPassword("");
      setOpen(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save it");
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Row
        id="sign-in-name"
        title="Sign-in name"
        control={
          <Value
            text={login}
            label="Change sign-in name"
            onChange={() => {
              setValue("");
              setPassword("");
              setError(null);
              setOpen(true);
            }}
          />
        }
      />
      <FormDialog
        open={open}
        onOpenChange={setOpen}
        title="Sign-in name"
        submitLabel="Save"
        busy={busy}
        error={error}
        onSubmit={save}
      >
        <Input aria-label="New sign-in name" placeholder="New sign-in name" value={value} maxLength={24} autoFocus required aria-invalid={!!problem} onChange={(e) => setValue(e.target.value)} />
        {problem && <p className="text-xs text-muted-foreground">{problem}</p>}
        <Input type="password" autoComplete="current-password" aria-label="Current password" placeholder="Current password" value={password} required onChange={(e) => setPassword(e.target.value)} />
      </FormDialog>
    </>
  );
}

/** Password: the value is never shown; [Change] opens the dialog that takes the current and the new password. */
function PasswordRow() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Row id="password" title="Password" control={<Value text="••••••••" label="Change password" onChange={() => setOpen(true)} />} />
      <PasswordDialog open={open} onClose={() => setOpen(false)} />
    </>
  );
}

function PasswordDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch("/api/auth/password", {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ current, password: next }),
      });
      const d = (await r.json().catch(() => ({}))) as { error?: string };
      if (!r.ok) throw failure(r, d);
      toast.success("Password changed");
      setCurrent("");
      setNext("");
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not change it");
    } finally {
      setBusy(false);
    }
  };
  return (
    <FormDialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title="Password"
      description="Signs this account out everywhere else."
      submitLabel="Save"
      busy={busy}
      error={error}
      onSubmit={submit}
    >
      <Input name="current" type="password" autoComplete="current-password" placeholder="Current password" aria-label="Current password" value={current} onChange={(e) => setCurrent(e.target.value)} autoFocus required />
      <Input name="next" type="password" autoComplete="new-password" placeholder="New password (10+ characters)" aria-label="New password" minLength={10} value={next} onChange={(e) => setNext(e.target.value)} required />
    </FormDialog>
  );
}
