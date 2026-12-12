import { useState } from "react";
import { useLocation, useNavigate } from "react-router";
import {
  ChevronDown,
  BarChart3,
  Check,
  Globe,
  Laptop,
  LifeBuoy,
  LogOut,
  Plus,
  Server,
  Settings,
  UserRound,
} from "lucide-react";
import { logout, signsIn, useAuth } from "@/lib/auth";
import { isPhoneHub, isPhonePath } from "@/lib/mobile";
import { accountItemsFor } from "@/lib/plugin";
import { AccountAvatar } from "@/components/settings/AccountSection";
import { hasThisMac, useThisMac } from "@/components/settings/ThisMacSection";
import { switchServer } from "@/components/settings/ServersSection";
import { webPlugins } from "@/plugins.gen";
import { isPublicReviewPath, isPublicSharePath } from "./AuthGate";
import { ReportProblemDialog } from "./ReportProblemDialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuShortcut,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";

/** Where CornerNav shows (signed in, not a phone or a public page). */
export function useAccountInCorner(): boolean {
  const me = useAuth((s) => s.me);
  const { pathname } = useLocation();
  return (
    !!me && !isPhoneHub() && !isPhonePath(pathname) &&
    !isPublicSharePath(pathname) && !isPublicReviewPath(pathname)
  );
}

/**
 * The account menu, top right beside the project switcher: in the Mac app the servers it opens (pick one to switch),
 * then Settings, Community, Usage, the plug-ins' items, sign out. A team lives on its server, so the servers are the teams.
 */
export function UserMenu({ compact }: { /** The picture alone, where room is short: the name is the menu's first line. */ compact?: boolean } = {}) {
  const required = useAuth((s) => s.required);
  const me = useAuth((s) => s.me);
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [reporting, setReporting] = useState(false);
  // the app's servers, asked only while the menu is open (its last answer paints at once)
  const desktop = hasThisMac();
  const mac = useThisMac(open && desktop);
  const servers = mac?.servers ?? [];
  const current = servers.find((v) => v.current);

  if (!me) return null;
  const pluginItems = accountItemsFor(me, webPlugins);

  return (
    // in chat mode the account stands under the chats, so a page's own bar leaves it out (index.css)
    <span data-user-menu className="flex items-center gap-0.5">
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          <button
            title={compact || desktop ? `Account: ${me.name ?? me.username}` : "Account menu"}
            aria-label="Account menu"
            className="flex h-11 items-center gap-1.5 rounded-md border border-border px-2 sm:h-8 sm:gap-2 text-xs text-foreground outline-none transition-colors hover:bg-accent data-[state=open]:bg-accent"
          >
            <AccountAvatar
              picture={me.picture}
              initial=""
              className="h-5 w-5"
              fallback={
                <span className="flex h-5 w-5 items-center justify-center rounded bg-muted">
                  <UserRound className="h-3.5 w-3.5 text-muted-foreground" />
                </span>
              }
            />
            {!compact && <span className="hidden max-w-28 truncate sm:inline">{me.name ?? me.username}</span>}
            <ChevronDown className="h-3 w-3 text-muted-foreground" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" collisionPadding={8} className="w-64">
          <DropdownMenuLabel className="flex items-center gap-2.5 px-2 py-2 font-normal">
            {desktop && <AccountAvatar picture={me.picture} initial={(me.name || me.username).slice(0, 1)} className="size-8" />}
            <span className={desktop ? "truncate text-sm font-semibold text-foreground" : "truncate text-xs font-medium text-foreground"}>
              {me.name ?? me.username}
            </span>
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
          {mac && (
            <>
              <DropdownMenuLabel className="text-[10px] font-normal uppercase tracking-wider text-muted-foreground">
                Servers
              </DropdownMenuLabel>
              {servers.map((v) => (
                <DropdownMenuItem
                  key={v.id}
                  aria-current={v.current ? "true" : undefined}
                  onSelect={() => { if (!v.current) void switchServer(v, current); }}
                  className="text-xs"
                >
                  {v.id === "this-mac" ? <Laptop /> : <Server />}
                  <span className="min-w-0 flex-1 truncate">{v.name}</span>
                  {v.current && <Check className="text-foreground" />}
                </DropdownMenuItem>
              ))}
              <DropdownMenuItem onSelect={() => navigate("/settings/servers?add=1")} className="text-xs text-muted-foreground">
                <Plus /> Add server
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          <DropdownMenuItem onSelect={() => navigate("/settings")} className="text-xs">
            <Settings /> Settings
            <DropdownMenuShortcut>⌘,</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => navigate("/community")} className="text-xs">
            <Globe /> Community
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => navigate("/usage")} className="text-xs">
            <BarChart3 /> Usage
          </DropdownMenuItem>
          {pluginItems.map((item) => (
            <DropdownMenuItem key={item.to} onSelect={() => navigate(item.to)} className="text-xs">
              <item.icon /> {item.label}
            </DropdownMenuItem>
          ))}
          <DropdownMenuItem onSelect={() => setReporting(true)} className="text-xs">
            <LifeBuoy /> Report a problem
          </DropdownMenuItem>

          {signsIn(required, me) && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onSelect={() => void logout()}
                className="text-xs text-muted-foreground"
              >
                <LogOut /> Sign out
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {reporting && <ReportProblemDialog onClose={() => setReporting(false)} />}
    </span>
  );
}
