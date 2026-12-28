import { Check, ChevronDown } from "lucide-react";
import { destinationName, type SocialHome } from "@contracts/social";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { PlatformMark } from "./PlatformMark";

type Profile = SocialHome["accounts"][number];

export function Channels({
  accounts,
  account,
  platform,
  planning,
  purpose,
  choose,
}: {
  accounts: Profile[];
  account: string;
  platform?: Profile["platform"];
  planning: boolean;
  purpose?: string;
  choose: (key: string, platform?: string) => void;
}) {
  const active = accounts.find((a) => a.key === account);
  const networks = [...new Set(accounts.map((a) => a.platform))];
  const name = (p: Profile["platform"]) => (p === "youtube" ? "YouTube" : p === "instagram" ? "Instagram" : "Facebook");
  const label = active ? destinationName(active) : platform ? name(platform) : planning ? "All platforms" : "Choose a profile";
  const content = (
    <>
      {platform ? (
        <PlatformMark platform={platform} />
      ) : active ? (
        <PlatformMark platform={active.platform} />
      ) : (
        <span className="flex -space-x-1">
          {networks.map((p) => (
            <PlatformMark key={p} platform={p} className="size-4" />
          ))}
        </span>
      )}
      <span className="truncate">{label}</span>
    </>
  );
  if (!planning && accounts.length === 1 && active)
    return <span className="inline-flex max-w-full items-center gap-2 text-sm font-medium">{content}</span>;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" className="h-10 max-w-full min-w-0 sm:h-9" aria-label={label}>
          {purpose && active && <span className="text-muted-foreground">{purpose}</span>}
          {content}
          <ChevronDown />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-72 max-w-[92vw] rounded-xl p-1.5">
        <DropdownMenuLabel>{planning ? "Show posts from" : (purpose ?? "Working profile")}</DropdownMenuLabel>
        {planning && (
          <>
            <DropdownMenuItem onSelect={() => choose("")}>All platforms{!platform && <Check className="ml-auto" />}</DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        )}
        {networks.map((network) => {
          const profiles = accounts.filter((a) => a.platform === network);
          return (
            <div key={network}>
              {planning && profiles.length > 1 && (
                <DropdownMenuItem onSelect={() => choose("", network)}>
                  <PlatformMark platform={network} />
                  All {name(network)} profiles{!account && platform === network && <Check className="ml-auto" />}
                </DropdownMenuItem>
              )}
              {profiles.map((a) => (
                <DropdownMenuItem key={a.key} className="gap-3 py-2" onSelect={() => choose(a.key)}>
                  <PlatformMark platform={network} />
                  <span className="min-w-0">
                    <span className="block font-medium">{name(network)}</span>
                    <span className="block truncate text-xs text-muted-foreground">@{a.handle}</span>
                  </span>
                  {(active === a || (!account && platform === network && profiles.length === 1)) && <Check className="ml-auto" />}
                </DropdownMenuItem>
              ))}
            </div>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
