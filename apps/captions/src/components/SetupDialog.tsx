import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useSearchParams } from "react-router";
import type { LibrarySummary } from "@contracts/library";
import { X } from "lucide-react";
import { TOOLS } from "@contracts/tools";
import type { Job } from "@contracts/work-prefs";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { AccountSetupView, useMacAccount } from "@/components/setup/AccountStep";
import { AgentsStep } from "@/components/setup/AgentsStep";
import { ConnectStep, HERE } from "@/components/setup/ConnectStep";
import { HelperPair, HelperSetup } from "@/components/setup/HelperStep";
import { hasThisMac, useThisMac } from "@/components/settings/ThisMacSection";
import type { ProvidersView } from "@contracts/providers";
import { useCachedLoad } from "@/lib/local-cache";
import { getProviders } from "@/lib/providers";
import { HowPicker, PictureCard } from "@/components/setup/HowPicker";
import { LookArt } from "@/components/setup/HowArt";
import { JobStep } from "@/components/setup/JobStep";
import { SetupChecklist } from "@/components/setup/SetupChecklist";
import { saveFailed } from "@/components/settings/ui";
import { SocialStep } from "@/components/setup/SocialStep";
import { LibrarySetup } from "@/pages/library/Setup";
import { getWatch, listLibraries } from "@/lib/library";
import { useShareTheme, type ThemeChoice } from "@/components/ShareTheme";
import { OwnAiStep } from "@/components/setup/OwnAiStep";
import { canUse, useAuth, useMe } from "@/lib/auth";
import { firstWriter } from "@/lib/first-task";
import { PhoneFootage } from "./setup/PhoneFootage";
import { FirstVideo } from "./setup/FirstVideo";
import { isPhoneHub } from "@/lib/mobile";
import {
  setupFlag,
  setupOpen,
  setupFinished,
  setupOpensItself,
  setupStepFromParam,
  setupAsked,
  useSetup,
  useSetupLive,
  useSetupShown,
  useWorkPrefs,
  useWorkTalk,
  type SetupStep,
} from "@/lib/setup";
import { useWorkspace } from "@/lib/workspace";
import { cn } from "@/lib/utils";

/** Each screen: its title and the line under it (none on the two that need none). */
const STEP: Record<SetupStep, { title: string; hint: string }> = {
  theme: { title: "Pick your look", hint: "" },
  job: { title: "What do you want to do first?", hint: "" },
  agents: { title: "Connect your AI", hint: "Creator Toolset works with the ChatGPT, Claude, Google, Grok or Meta plan you already have." },
  connect: { title: "Connect your computers", hint: "Add a phone or another computer." },
  folders: {
    title: "Where are your videos?",
    hint: "The folders with footage, music and sound effects, read by the Editor and the Media Library.",
  },
  how: { title: "How do you work best?", hint: "" },
  social: { title: "Connect your social accounts", hint: "A sign-in lets the app read your posts and numbers." },
  check: { title: "Setup checklist", hint: "What each tool turned on needs, and what else it can do." },
  own: { title: "Add Creator Toolset to an AI app", hint: "Installs Creator Toolset in the AI apps on this computer." },
  // the screen is a sign-in card with its own title and words (setup/AccountStep.tsx): this title is read out, not shown
  account: { title: "Account", hint: "" },
  // titled with the other computer's name when there is one (SetupDialog)
  helper: { title: "Help with heavy work", hint: "This computer makes drafts and renders when the other computer is busy." },
};

/** "Pick your look": the choices Settings → Appearance has, under setup's names. */
const LOOK_CHOICES: Array<{ id: ThemeChoice; name: string }> = [
  { id: "system", name: "System" },
  { id: "light", name: "Light" },
  { id: "dark", name: "Dark" },
];

/** "Connect your AI" is about this computer only. */
const THIS_COMPUTER: ReadonlySet<string> = new Set([HERE]);
const PRIMARY = "min-w-28 bg-[var(--tint)] text-white hover:bg-[var(--tint)] hover:brightness-110";

/** Home opens on creation. Deep links open exactly the requested control over the current page. */
export function SetupDialog() {
  const me = useMe();
  const real = !!me;
  const view = useSetup((s) => s.view);
  const load = useSetup((s) => s.load);
  const failed = useWorkPrefs((s) => s.failed);
  const saving = useWorkPrefs((s) => s.pending);
  const prefs = useWorkPrefs((s) => s.prefs);
  const loadPrefs = useWorkPrefs((s) => s.load);
  const { setTalk } = useWorkTalk();
  const theme = useShareTheme();
  const { projects, loaded, load: loadProjects } = useWorkspace();
  const [params, setParams] = useSearchParams();
  const [library, setLibrary] = useState<LibrarySummary | null>(); // "Where are your videos?": the library its setup is for (null: none)
  const [ownSlot, setOwnSlot] = useState<HTMLElement | null>(null); // where the AI apps screen shows its rows
  const { pathname } = useLocation();
  const asked = setupAsked(pathname, params.get("setup"));
  // the Help screen: this Mac, and the account's other computers. It opens only from a press (Settings → Setup, ?setup=helper)
  const macApp = hasThisMac();
  const bridge = useThisMac(macApp && !!me && asked === "helper"); // asked every 3 s: only while the Help screen is up
  // read only in the Mac app (the screen is about this computer): a browser never loads it for this
  const { data: providers } = useCachedLoad<ProvidersView>(macApp ? "/api/providers" : null, getProviders, { topic: ["providers", "devices"], own: true });
  const self = bridge?.device ?? document.documentElement.dataset.macDevice ?? null;
  const others = (providers?.devices ?? []).filter((d) => d.owner === me?.username && d.id !== self).sort((a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0));
  const [dismissed, setDismissed] = useState<{ user: string; remember: boolean }>();
  const [retry, setRetry] = useState(0);
  const [checked, setChecked] = useState<string>();
  const user = me?.username;
  const home = pathname === "/" && !params.size;
  const pending = !!user && ((dismissed?.user === user && dismissed.remember) || setupFlag(user, "explore").get());
  const offer = home && dismissed?.user !== user && !pending && !isPhoneHub() && !(view && setupFinished(view));
  // A cached unfinished setup can predate Explore Home in this or another window.
  // Wait for the refresh before pinning ?setup=start, which stays open even when the reply says done.
  const firstRun = offer && checked === user && setupOpensItself({ loaded, projects: projects.length });
  const open = real && setupOpen(view, asked, { firstRun, phone: isPhoneHub() });
  const entry = !setupStepFromParam(asked);
  const step: SetupStep = setupStepFromParam(asked) ?? "theme";
  const waiting = real && (!view || (entry && !loaded)) && (
    (offer && projects.length === 0 && checked === user) ||
    (asked !== null && (!isPhoneHub() || asked === "check"))
  );
  // Pin the route before the first workspace appears. A direct project link never visits this screen.
  useEffect(() => {
    if (open && asked === null) setParams({ setup: "start" }, { replace: true });
  }, [open, asked, setParams]);
  useEffect(() => {
    useSetupShown.setState({ shown: open || waiting });
    return () => useSetupShown.setState({ shown: false });
  }, [open, waiting]);

  useEffect(() => {
    if (!user) return;
    let live = true;
    void Promise.all([load(), loaded ? null : loadProjects()]).then(() => {
      if (live) setChecked(user);
    });
    return () => { live = false; };
  }, [user, retry, loaded, load, loadProjects]);

  // Dismiss immediately. On a failed write remember the choice here and try again on Home or reconnect.
  // The revision protects a project started in another window while the server was unavailable.
  const complete = view && setupFinished(view);
  const revision = view?.first?.revision;
  useEffect(() => {
    if (!user || !pending) return;
    if (complete) return setupFlag(user, "explore").set(false);
    if (!home || !loaded || revision === undefined) return;
    let saving = false;
    const sync = () => {
      if (saving || user !== useAuth.getState().me?.username) return;
      const { view, save } = useSetup.getState();
      const first = view?.first;
      if (!view || !first || first.task || first.workspace !== useWorkspace.getState().currentProjectId || setupFinished(view)) return;
      saving = true;
      void save({ done: true, tools: view.tools ?? TOOLS.filter((t) => canUse(me, t)), first: { ...first, task: { kind: "start" } } })
        .catch(() => { /* Retry the local choice on reconnect. */ })
        .finally(() => { saving = false; });
    };
    sync();
    window.addEventListener("online", sync);
    window.addEventListener("focus", sync);
    return () => {
      window.removeEventListener("online", sync);
      window.removeEventListener("focus", sync);
    };
  }, [user, me, pending, complete, home, loaded, revision]);
  useEffect(() => {
    if (open && step === "folders" && library === undefined)
      // the owner's only, as on the Media Library page: its watch list answers no one else
      void listLibraries()
        .then(async (l) => (l[0] && (await getWatch(l[0].id)) ? l[0] : null))
        .then(setLibrary, () => setLibrary(null));
  }, [open, step, library]);
  useEffect(() => {
    if (real) void loadPrefs();
  }, [real, loadPrefs]);
  useSetupLive(open);
  const account = useMacAccount({ on: open && step === "account", first: "offered" });
  const wasSignedOut = useRef(false);
  useEffect(() => {
    if (!open || step !== "account") { wasSignedOut.current = false; return; }
    if (account.account.state === "signedIn" && wasSignedOut.current) {
      setParams((p) => (p.delete("setup"), p.delete("alone"), pathname === "/" && p.delete("first"), p), { replace: true });
    }
    if (account.account.state === "signedOut") wasSignedOut.current = true;
  }, [account.account.state, open, step, setParams]);
  // the AI panel connected one: read the setup again now, so Continue lights up without waiting for the next look
  const onConnected = useCallback((on: boolean) => void (on && load()), [load]);

  if (!me) return null;
  const dismiss = (remember: boolean) => {
    if (remember) setupFlag(me.username, "explore").set(true);
    setDismissed({ user: me.username, remember });
  };
  if (waiting) {
    const failed = checked === user;
    const close = () => {
      dismiss(entry);
      setParams((p) => (p.delete("setup"), p.delete("alone"), p.delete("first"), p), { replace: true });
    };
    return <Dialog open onOpenChange={(o) => !o && close()}>
      <DialogContent>
        <DialogTitle>{failed ? "Setup couldn’t load" : "Loading setup…"}</DialogTitle>
        <DialogDescription>{failed ? "Check your connection and try again." : "You can close this window and return to setup later."}</DialogDescription>
        <div className="flex gap-2">
          {failed && <Button onClick={() => { setChecked(undefined); setRetry((n) => n + 1); }}>Retry</Button>}
          <Button variant="outline" onClick={close}>{pathname === "/" ? "Explore Home" : "Close"}</Button>
        </div>
      </DialogContent>
    </Dialog>;
  }
  if (!view || !open) return null;
  if (entry) return loaded ? <FirstVideo key={me.username} me={me} onDismiss={dismiss} /> : null;
  if (!prefs) return null;
  const mine = TOOLS.filter((t) => canUse(me, t));
  const tools = view.tools ?? mine;
  const leave = () => setParams((p) => (p.delete("setup"), p.delete("alone"), pathname === "/" && p.delete("first"), p), { replace: true });
  const close = () => {
    // Preserve an unfinished connection opened on Home, including links from older installs.
    // On a project page the mounted project is itself the return destination.
    if (pathname === "/" && !view.first?.task && !setupFinished(view) &&
        (step === "social" || step === "agents" || step === "account" || step === "own" || step === "connect")) {
      dismiss(false);
      void firstWriter().then((write) => write({ kind: step })).catch(() => saveFailed("Your place wasn’t saved. Try again."));
    }
    leave();
  };
  const closeLabel = "Close";
  const pickJob = (job: Job) => void useWorkPrefs.getState().put({ job });
  const { hint } = STEP[step];
  // "Where are your videos?" opens alone (the assistant's
  // next steps, a link) it is the Media Library's own setup, in place of this window. Nothing while it loads; with
  // none to set up (not the owner) the window's own screen shows
  if (step === "folders" && library === undefined) return null;
  if (step === "folders" && library) return <LibrarySetup library={library} onDone={() => (void load(), leave())} onClose={leave} />;

  return (
    <Dialog open onOpenChange={(o) => !o && close()}>
      <DialogContent
        showCloseButton={false}
        data-social-setup={step === "social" ? "" : undefined}
        // a press outside (the Mac window's title bar, the page behind) never closes setup
        onInteractOutside={(e) => e.preventDefault()}
        onOpenAutoFocus={(e) => e.preventDefault()}
        {...(!hint && { "aria-describedby": undefined })}
        className={cn(
          // as tall as the screen allows (680px at most): the header and footer stay put and only the body scrolls,
          // so a small window shows a usable step rather than a thin strip
          // text-pretty: no word left alone on a line anywhere in setup (owner, 11-13: "I don't like the hanging words")
          "flex h-[min(680px,calc(100dvh-2rem))] w-[min(820px,calc(100vw-3rem))] max-w-none flex-col gap-0 overflow-hidden rounded-2xl p-0 text-pretty shadow-2xl shadow-black/40 sm:max-w-none",
          "max-sm:h-dvh max-sm:w-screen max-sm:rounded-none max-sm:border-0 max-sm:pt-[env(safe-area-inset-top)]",
        )}
      >
        <header className="shrink-0 px-6 pt-5 sm:px-8">
          <div className="flex items-center gap-3">
            <span className="flex-1" />
            <button
              type="button"
              onClick={close}
              aria-label={closeLabel}
              title={closeLabel}
              className="-mr-2 flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <X className="size-4" />
            </button>
          </div>
          <DialogTitle className={cn("mt-4 text-2xl font-semibold tracking-tight", step === "account" && "sr-only")}>
            {step === "helper" && others[0] ? `Help ${others[0].name} with heavy work` : STEP[step].title}
          </DialogTitle>
          {hint && <DialogDescription className="mt-1.5 text-sm">{hint}</DialogDescription>}
        </header>

        <div
          key={step}
          className={cn(
            "min-h-0 flex-1 px-6 pb-5 pt-5 sm:px-8 motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-right-2 motion-safe:duration-200",
            // the bar's 8px are always kept, out of the right padding: nothing moves when a screen starts to scroll
            "overflow-y-scroll bars:pr-4 sm:bars:pr-6",
          )}
        >
          {step === "theme" && (
            <div role="radiogroup" aria-label="Pick your look" className="grid gap-4 sm:grid-cols-3">
              {LOOK_CHOICES.map((o) => (
                <PictureCard key={o.id} on={theme.choice === o.id} onClick={() => theme.setChoice(o.id)} art={<LookArt look={o.id} />} name={o.name} />
              ))}
            </div>
          )}

          {step === "agents" && <AgentsStep picked={THIS_COMPUTER} onConnectedChange={onConnected} />}


          {step === "connect" && params.has("first") && canUse(me, "media") && <PhoneFootage key={view.first?.workspace} />}
          {step === "connect" && <ConnectStep picked={THIS_COMPUTER} onPick={() => {}} />}

          {step === "helper" && (self && providers?.devices.some((d) => d.id === self) ? <HelperSetup device={self} /> : macApp ? <HelperPair /> : (
            <p className="text-sm text-muted-foreground">Open this in the Creator Toolset app on the other computer, or add that computer in Settings → Computers.</p>
          ))}

          {step === "job" && (
            <JobStep mine={mine} have={view.have} job={prefs.job ?? null} onPick={pickJob} ai={<AgentsStep picked={THIS_COMPUTER} onConnectedChange={onConnected} />} onChanged={() => void load()} />
          )}

          {step === "social" && <SocialStep />}

          {step === "check" && <SetupChecklist tools={view.tools ?? tools} have={view.have} />}

          {step === "how" && <HowPicker value={prefs.talk} onChange={(t) => void setTalk(t)} />}

          {step === "account" && <AccountSetupView account={account.account} providers={account.providers} busy={account.busy} onSignIn={account.signIn} />}

          {/* its rows are put here by the one OwnAiStep below */}
          {step === "own" && <div ref={setOwnSlot} />}
        </div>
        {/* Outside the body above, which starts over on every step: mounted from the question before it, so this
            computer's AI apps are read while that question is answered and the screen opens with its rows. */}
        {(step === "how" || step === "own") && <OwnAiStep into={step === "own" ? ownSlot : null} />}

        <footer className="flex shrink-0 items-center justify-between gap-2 border-t border-border/60 px-6 py-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:px-8">
          <div role="status" className="text-sm">
            {failed ? <>Changes haven’t been saved. <Button variant="outline" onClick={() => void useWorkPrefs.getState().retry()}>Retry</Button></> : saving && "Saving…"}
          </div>
          <Button onClick={close} disabled={saving || failed} className={PRIMARY}>Done</Button>
        </footer>
      </DialogContent>
    </Dialog>
  );
}
