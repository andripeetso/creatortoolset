import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import "./index.css";
import "./mac-desktop.css";
import "./components/settings/mac-settings.css";
import { initPersistence } from "@/lib/persist";
import { initLocalRecovery } from "@/lib/local-recovery";
import { hydrateLocalCache } from "@/lib/local-cache";
import { startSync, stopSync, tagWrites } from "@/lib/sync";
import { useAuth } from "@/lib/auth";
import { seedWorkspace } from "@/lib/workspace";
import { seedSetup } from "@/lib/setup";
import { AuthGate } from "@/components/AuthGate";
import { RootBoundary } from "@/components/StaleBuild";
import { ShareThemeProvider } from "@/components/ShareTheme";
import { loadFolderPlugins, reloadForFolderPlugins } from "@/lib/folder-plugins";
import { takePairingToken } from "@/lib/pairing";
import { PairingLanding } from "@/pages/PairingLanding";
import { watchWheelPlaces } from "@/lib/mac-wheel";
import { keepChatWheelOffPage } from "@/lib/page-scroll-lock";
import App from "./App.tsx";

watchWheelPlaces();
keepChatWheelOffPage();

// ⌘S / Ctrl+S never opens the browser's "Save page" dialog: everything autosaves,
// and pages that keep pending edits (Content Workshop) flush them on the same keys.
window.addEventListener(
  "keydown",
  (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") e.preventDefault();
  },
  true,
);

async function bootstrap() {
  // a pairing link opened in a browser: its own page, with no sign-in and nothing started (the code is the app's)
  const pairing = takePairingToken();
  if (pairing) return void createRoot(document.getElementById("root")!).render(<PairingLanding token={pairing} />);
  initPersistence();
  tagWrites();
  // every screen's saved copy into memory before the first render (lib/local-cache.ts), then live while signed in
  // and the page halves of the plug-ins switched on in the Mac app (lib/folder-plugins.tsx), so every screen has them
  await Promise.all([initLocalRecovery(), hydrateLocalCache(), loadFolderPlugins()]);
  // the shell's own saved copies into their stores, so the top bar and Home's marks are there on the first frame
  seedWorkspace();
  seedSetup();
  const live = (signedIn: boolean) => (signedIn ? startSync() : stopSync());
  live(!!useAuth.getState().me);
  useAuth.subscribe((s, prev) => {
    if (!!s.me === !!prev.me) return;
    live(!!s.me);
    if (s.me) void reloadForFolderPlugins();
  });

  // not an installable web app: drop a service worker and caches a browser still has from an older version
  if ("serviceWorker" in navigator) {
    void navigator.serviceWorker.getRegistrations().then((all) => all.forEach((r) => void r.unregister()));
    // not the speech and voice models (the library's own cache) and not this app's own "ct-local-" caches (the Media
    // Library's previews and lists): downloaded once, they work with no network
    if ("caches" in window)
      void caches.keys().then((keys) => keys.forEach((k) => k !== "transformers-cache" && !k.startsWith("ct-local-") && void caches.delete(k)));
  }

  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <RootBoundary>
      <BrowserRouter>
        <ShareThemeProvider>
          <AuthGate>
            <App />
          </AuthGate>
        </ShareThemeProvider>
      </BrowserRouter>
      </RootBoundary>
    </StrictMode>,
  );
}

void bootstrap();
