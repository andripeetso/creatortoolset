import { useState } from "react";
import { Building2, Flag, Instagram } from "lucide-react";
import type { SocialPlatform } from "@contracts/connectors";
import { Button } from "@/components/ui/button";
import { DialogClose, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { SettingsDialog, SettingsDialogContent } from "./ui";

/** Match the labels on Meta's own screens. The screens can appear in different orders. */
export function MetaAccessGuide({ platform }: { platform: SocialPlatform }) {
  if (platform !== "facebook" && platform !== "instagram") return null;
  const instagram = platform === "instagram";
  return (
    <aside aria-label="Meta access" className="space-y-2 rounded-lg border bg-muted/40 p-3 text-sm sm:space-y-3">
      <p>
        <strong className="font-semibold">You can choose just one Page.</strong>{" "}
        In Meta, these options let you pick from a list without including future Pages.
      </p>
      <ul className="space-y-2 sm:space-y-2.5">
        <li className="flex gap-2">
          <Building2 aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          <div>
            <p className="font-medium">Opt in to current Businesses only</p>
            <p className="text-muted-foreground">Select the business that manages the Page.</p>
          </div>
        </li>
        <li className="flex gap-2">
          <Flag aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          <div>
            <p className="font-medium">Opt in to current Pages only</p>
            <p className="text-muted-foreground">{instagram ? "Select the Page linked to Instagram." : "Select the Page you want to connect."}</p>
          </div>
        </li>
        {instagram && (
          <li className="flex gap-2">
            <Instagram aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <div>
              <p className="font-medium">Opt in to current Instagram accounts only</p>
              <p className="text-muted-foreground">Select the linked Business or Creator account.</p>
            </div>
          </li>
        )}
      </ul>
      <p className="border-t pt-2.5 text-xs leading-relaxed text-muted-foreground">
        If Meta skips these choices, look for <strong className="font-medium text-foreground">Edit previous settings</strong>.
        Keep any Pages and accounts you still use checked.
      </p>
    </aside>
  );
}

/** Standalone sign-in rows have no Add dialog to hold the guide. */
export function MetaSignInButton({ platform, label, ariaLabel, disabled, account, href, onContinue }: {
  platform: SocialPlatform;
  label: string;
  ariaLabel?: string;
  disabled?: boolean;
  account?: string;
} & ({ href: string; onContinue?: never } | { href?: never; onContinue: () => void })) {
  const [open, setOpen] = useState(false);
  return (
    <SettingsDialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" size="sm" variant="outline" aria-label={ariaLabel} disabled={disabled}>{label}</Button>
      </DialogTrigger>
      <SettingsDialogContent aria-describedby={undefined} className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="break-words pr-5">{platform === "instagram" ? "Instagram" : "Facebook"}{account && " · " + account}</DialogTitle>
        </DialogHeader>
        <MetaAccessGuide platform={platform} />
        <DialogClose asChild>
          {href ? <Button asChild><a href={href}>Continue to Facebook</a></Button> :
            <Button type="button" disabled={disabled} onClick={onContinue}>Continue to Facebook</Button>}
        </DialogClose>
      </SettingsDialogContent>
    </SettingsDialog>
  );
}
