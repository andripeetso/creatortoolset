import { useEffect, useId, useRef, useState } from "react";
import { Check, QrCode } from "lucide-react";
import QRCode from "qrcode";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { IPHONE_DOWNLOAD } from "@/lib/pairing";
import { useAuth } from "@/lib/auth";
import { setNetworkAccess, thisMacBridge } from "@/lib/thisMac";
import { untilAccess, type Endpoint, accessName, atTime, endpointName, expiresIn, hostOf, ms, READ_ONLY, STANDARD, createPairingLink, type AccessScope, type CreatedLink, type PairingLink } from "@/lib/access";
import { FormDialog } from "./ui";
import { inputCls } from "./helpers";

const ACCESS: { id: "read" | "standard"; title: string; description: string; scopes: AccessScope[] }[] = [
  { id: "read", title: "Read only", description: "Sees your work, changes nothing", scopes: READ_ONLY },
  { id: "standard", title: "Standard", description: "Works as you do, and can add or revoke other devices", scopes: STANDARD },
];

/** Create link: a one-time link another device signs in with, its name and what it may do. */
export function CreateLinkDialog({ open, onOpenChange, onCreated }: { open: boolean; onOpenChange: (o: boolean) => void; onCreated: (link: CreatedLink) => void }) {
  const [label, setLabel] = useState("");
  const [access, setAccess] = useState<"read" | "standard">("standard");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (open) return;
    setLabel("");
    setAccess("standard");
    setError(null);
  }, [open]);
  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const name = label.trim();
      const link = await createPairingLink({ ...(name ? { label: name } : {}), scopes: ACCESS.find((a) => a.id === access)!.scopes });
      onCreated(link);
      onOpenChange(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not create the link.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <FormDialog open={open} onOpenChange={onOpenChange} title="Create link" submitLabel="Create link" busy={busy} error={error} onSubmit={create}>
      <a className="text-sm underline underline-offset-4" href={IPHONE_DOWNLOAD} target="_blank" rel="noreferrer">Get the iPhone app on the App Store</a>
      <label className="block space-y-1.5">
        <span className="block text-xs font-medium">Name (optional)</span>
        <input className={cn(inputCls, "w-full text-sm")} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. Living room iPad" disabled={busy} autoFocus />
      </label>
      <div role="radiogroup" aria-label="Access" className="divide-y divide-border/50 rounded-lg border border-border/60">
        {ACCESS.map((a) => (
          <button
            key={a.id}
            type="button"
            role="radio"
            aria-checked={access === a.id}
            disabled={busy}
            onClick={() => setAccess(a.id)}
            className="flex w-full items-center gap-3 px-3 py-2.5 text-left hover:bg-muted/40"
          >
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium">{a.title}</span>
              <span className="block text-xs text-muted-foreground">{a.description}</span>
            </span>
            <Check className={cn("size-4 shrink-0 text-foreground", access !== a.id && "invisible")} aria-hidden />
          </button>
        ))}
      </div>
    </FormDialog>
  );
}

/** Copies a value; where the clipboard can't, `onFail` gets the value to show for copying by hand. */
async function copy(value: string, what: string, onFail: (value: string) => void) {
  try {
    if (!navigator.clipboard?.writeText) throw new Error("no clipboard");
    await navigator.clipboard.writeText(value);
    toast.success(`${what} copied`);
  } catch {
    onFail(value);
  }
}

/**
 * One live pairing link: its name, "Expires in …" (the time itself on hover), what it may do, and Revoke. The link made in
 * this page also has its code: the QR code with the address it opens (a list of addresses when there are several), Copy
 * link and Copy code. A link that ran out is not drawn.
 */
export function PairingLinkCard({ link, created, now, startOpen = false, onRevoke }: {
  link: PairingLink;
  /** the code and addresses, only where this page made the link */
  created?: CreatedLink;
  now: number;
  startOpen?: boolean;
  onRevoke: (id: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(startOpen);
  const [pick, setPick] = useState(0);
  const [qr, setQr] = useState<{ url: string; image: string | null }>();
  const local = useAuth((s) => s.kind === "mac") && !!thisMacBridge() &&
    ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname);
  const [addresses, setAddresses] = useState<Endpoint[]>([]);
  const [connecting, setConnecting] = useState(false);
  const [problem, setProblem] = useState("");
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), [link.id]);
  const connect = async () => {
    const controller = new AbortController();
    pending.current = controller;
    setConnecting(true);
    setProblem("");
    const error = await setNetworkAccess(true);
    const list = error ? null : await untilAccess(true, controller.signal);
    if (controller.signal.aborted) return;
    setConnecting(false);
    if (!list) return setProblem(error || "No network address yet. Check Wi-Fi and try again.");
    setAddresses(list);
    window.dispatchEvent(new Event("ct-network-access"));
    setOpen(true);
  };
  const [byHand, setByHand] = useState<string | null>(null);
  const [revoking, setRevoking] = useState(false);
  const panel = useId();
  // Keep the live single-use code across the server restart.
  const urls = !created ? [] : created.urls.length ? created.urls : addresses.map(({ kind, httpBaseUrl }) => ({
    kind, url: httpBaseUrl.replace(/\/$/, "") + "/#token=" + created.credential,
  }));
  const url = urls[Math.min(pick, urls.length - 1)]?.url;
  useEffect(() => {
    if (!open || !url) return;
    let live = true;
    void QRCode.toDataURL(url, { margin: 1, width: 176 }).then((d) => live && setQr({ url, image: d }), () => live && setQr({ url, image: null }));
    return () => void (live = false);
  }, [open, url]);
  if (ms(link.expiresAt) <= now) return null;
  const revoke = async () => {
    setRevoking(true);
    await onRevoke(link.id).catch((e: Error) => toast.error("Could not revoke the link", { description: e.message }));
    setRevoking(false);
  };
  return (
    <div data-pairing-link={link.id} className="px-3 py-2.5 sm:px-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium">{link.label || "Pairing link"}</div>
          <div className="text-xs text-muted-foreground">
            <span title={atTime(link.expiresAt)}>{expiresIn(link.expiresAt, now)}</span> · {accessName(link.scopes)}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {created && url && (
            <Button size="sm" variant={open ? "secondary" : "outline"} aria-expanded={open} aria-controls={panel} onClick={() => setOpen((o) => !o)}>
              <QrCode /> QR code
            </Button>
          )}
          {created && (
            <Button size="sm" variant="outline" onClick={() => void copy(created.credential, "Code", setByHand)}>
              Copy code
            </Button>
          )}
          <Button size="sm" variant="outline" className="text-red-600 dark:text-red-400" disabled={revoking} onClick={() => void revoke()}>
            Revoke
          </Button>
        </div>
      </div>
      {!created && <p className="pt-1 text-xs text-muted-foreground">Its code shows only in the window that made it.</p>}
      {created && !url && <div className="mt-3 grid justify-items-start gap-2 text-sm">
        {local ? <>
          <p>Connect your iPhone and Mac to the same Wi-Fi. Network access lets other computers and phones on this network reach this Mac.</p>
          <Button size="sm" onClick={() => void connect()} disabled={connecting || revoking}>
            {connecting ? "Waiting for this Mac…" : "Turn on Network access"}
          </Button>
          {problem && <p role="alert" className="text-destructive">{problem}</p>}
        </> : <p>No address is available for this phone. Check the server’s network connection and create a new link, or enter its address and this code in the iPhone app.</p>}
      </div>}
      {byHand && (
        <label className="block space-y-1 pt-2">
          <span className="block text-xs text-muted-foreground">Copying is not available here. Copy it by hand:</span>
          <input readOnly value={byHand} className={cn(inputCls, "w-full font-mono")} onFocus={(e) => e.currentTarget.select()} autoFocus />
        </label>
      )}
      {open && created && url && (
        <div id={panel} className="mt-3 flex flex-col gap-4 border-t border-border/50 pt-3 sm:flex-row sm:items-start">
          <div className="min-w-0 flex-1 space-y-3">
            {qr?.url === url && (qr.image
              ? <p className="text-sm">{urls[pick]?.kind === "lan" && "Use the same Wi-Fi network. "}In the iPhone app, choose Other ways to connect and scan this code.</p>
              : <p role="alert" className="text-sm">The QR code couldn’t load. Copy the link and open it on your phone.</p>)}
            {urls.length > 1 && (
              <div role="radiogroup" aria-label="Address the QR code and link use" className="divide-y divide-border/50 rounded-lg border border-border/60">
                {urls.map((u, i) => (
                  <button key={u.url} type="button" role="radio" aria-checked={u.url === url} onClick={() => setPick(i)} className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left hover:bg-muted/40">
                    <span className="text-xs font-medium">{endpointName(u.kind, u.url)}</span>
                    <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{hostOf(u.url)}</span>
                    <Check className={cn("size-3.5 shrink-0", u.url !== url && "invisible")} aria-hidden />
                  </button>
                ))}
              </div>
            )}
            <div className="flex items-center gap-2 rounded-lg border border-border/60 bg-muted/30 px-2.5 py-1.5">
              <code title={url} className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">{url}</code>
              <Button size="xs" variant="ghost" onClick={() => void copy(url, "Link", setByHand)}>
                Copy link
              </Button>
            </div>
          </div>
          {qr?.url === url && qr.image && <img src={qr.image} alt="QR code: scan it with the phone or iPad to sign in" width={176} height={176} className="self-center rounded-lg bg-white p-1.5 sm:self-start" />}
        </div>
      )}
    </div>
  );
}
