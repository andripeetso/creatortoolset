import { useState } from "react";
import { Copy } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { chooseAccount, linkAccount, loginLink, type ConnectorsView, type SocialPlatform } from "@/lib/connectors";
import { undoable } from "@/lib/undo";
import { inputCls, msg } from "./helpers";
import { ListRow, SettingsDialog, SettingsDialogContent, saveFailed, useSettingsWorkspace } from "./ui";
import { PlatformLogo } from "./PlatformLogos";
import { MetaAccessGuide } from "./MetaAccess";

/** Format handles and follower counts the same way in Settings and the two pickers. */
export const at = (handle: string) => `@${handle.replace(/^@+/, "")}`;
export function summaryOf(handle: string, followers?: number) {
  if (followers === undefined) return at(handle);
  const count = followers >= 10_000 ? `${Math.round(followers / 1000).toLocaleString("en-US")}k` : followers.toLocaleString("en-US");
  return `${at(handle)} · ${count} followers`;
}

/** Start the clipboard write during the click. WebKit can refuse it after the request finishes. */
async function copyLink(link: Promise<string>) {
  if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
    const text = link.then((url) => new Blob([url], { type: "text/plain" }));
    await navigator.clipboard.write([new ClipboardItem({ "text/plain": text })]);
  } else {
    await navigator.clipboard.writeText(await link);
  }
}

export function CopySignInLink({ href, platform, onStart, disabled, compact }: {
  href: string;
  platform: SocialPlatform;
  onStart: (closeNotice: () => void) => void;
  disabled?: boolean;
  compact?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ manual?: string }>();
  const closeNotice = () => setNotice(undefined);
  const meta = platform === "instagram" || platform === "facebook";
  const copy = async (button: HTMLButtonElement) => {
    setBusy(true);
    closeNotice();
    const link = loginLink(href);
    try {
      const [url, copied] = await Promise.all([link, copyLink(link).then(() => true, () => false)]);
      if (!button.isConnected) return;
      onStart(closeNotice);
      if (!copied) setNotice({ manual: url });
      // An icon on a standalone row has no Add dialog to keep beside the other browser.
      else if (meta && compact) setNotice({});
      else toast("Sign-in link copied", { description: "Open it in another browser within 15 minutes." });
    } catch (e) {
      if (button.isConnected) saveFailed(msg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Button type="button" variant="outline" size={compact ? "icon-sm" : "default"} aria-label="Copy sign-in link" title="Copy sign-in link"
        disabled={disabled || busy} onClick={(e) => void copy(e.currentTarget)}>
        <Copy />
        {!compact && (busy ? "Copying" : "Copy sign-in link")}
      </Button>
      {notice && (
        <SettingsDialog open onOpenChange={(open) => !open && closeNotice()}>
          <SettingsDialogContent aria-describedby={undefined} className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
            <DialogHeader><DialogTitle>{notice.manual ? "Sign-in link" : "Sign-in link copied"}</DialogTitle></DialogHeader>
            <p className="text-sm">{notice.manual ? "Copy this link and open it in another browser within 15 minutes." : "Open the link in another browser within 15 minutes."}</p>
            {notice.manual && (
              <input className={`${inputCls} w-full min-w-0 text-xs`} aria-label="Sign-in link" readOnly value={notice.manual}
                onFocus={(e) => e.currentTarget.select()} onClick={(e) => e.currentTarget.select()} />
            )}
            <MetaAccessGuide platform={platform} />
          </SettingsDialogContent>
        </SettingsDialog>
      )}
    </>
  );
}

type Options = NonNullable<ConnectorsView["choose"]>["options"];
type Existing = NonNullable<ConnectorsView["elsewhere"]>[number];

/** One list for the results of a sign-in and the accounts already available before signing in. */
export function AccountChoices({ options, accounts, projectId, choice, onDone }: {
  options: Options;
  accounts: Existing[];
  projectId?: string;
  choice?: ConnectorsView["choose"];
  onDone: () => void;
}) {
  const w = useSettingsWorkspace("list");
  const target = w.workspaces.find((p) => p.id === projectId);
  const [busy, setBusy] = useState<string | null>(null);
  const pick = async (key: string, current?: Existing) => {
    setBusy(key);
    try {
      if (current && target && current.projectId !== target.id) {
        const from = current.projectId ?? null;
        if (choice) await chooseAccount(choice, key, from);
        else await linkAccount(key, target.id, from);
        undoable(`moved to ${target.name}`, () => linkAccount(key, from, target.id));
      } else if (choice) {
        await chooseAccount(choice, key);
      }
      onDone();
    } catch (e) {
      saveFailed(msg(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="min-w-0 space-y-2">
      {target && <p className="break-words text-sm font-medium">{choice ? `For ${target.name}` : `Move to ${target.name}`}</p>}
      <div className="max-h-[45vh] divide-y overflow-y-auto rounded-md border">
        {options.map((o) => {
          const key = `${o.platform}:${o.platformId}`;
          const current = accounts.find((a) => a.key === key);
          const move = current?.projectId && target && current.projectId !== target.id;
          const reconnect = current && current.projectId === projectId;
          const label = o.name || o.handle;
          return (
            <ListRow
              key={key}
              icon={o.avatar ? <img src={o.avatar} alt="" className="size-6 rounded-full" /> : <PlatformLogo platform={o.platform} className="size-4" />}
              title={o.name || at(o.handle)}
              subtitle={summaryOf(o.handle, o.followers)}
              status={current && (current.projectId ? `Connected to ${w.name(current.projectId)}` : "No workspace")}
              actions={current && !target && !reconnect ? null : (
                <Button size="sm" variant="outline" aria-label={move ? `Move ${label} to ${target.name}` : reconnect ? `Reconnect ${label}` : `Add ${label}`} disabled={!!busy} onClick={() => void pick(key, current)}>
                  {busy === key ? (move ? "Moving" : "Connecting") : (move ? "Move here" : reconnect ? "Reconnect" : "Add")}
                </Button>
              )}
            />
          );
        })}
      </div>
    </div>
  );
}
