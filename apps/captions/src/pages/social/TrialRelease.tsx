import { Check, Minus } from "lucide-react";
import type { CalendarPost } from "@contracts/social";
import { PlatformMark } from "./PlatformMark";
import { trialReleases } from "./planning";

// Keep both columns in the same order, even in a phone's month cells.
export function TrialRelease({ post, detailed = false }: { post: CalendarPost; detailed?: boolean }) {
  return (
    <span className={detailed ? "grid gap-1.5" : "grid grid-cols-2 gap-1 [container-type:inline-size]"}>
      {trialReleases(post).map(({ platform, active, label, detail }) => (
        <span
          key={platform}
          title={detail}
          className={
            "flex min-w-0 items-center rounded border font-semibold " +
            (detailed
              ? "gap-2 px-2 py-1.5 text-sm "
              : "h-4 justify-center whitespace-nowrap text-[11px] leading-none [@container(min-width:4rem)]:h-[22px] [@container(min-width:5rem)]:gap-1 ") +
            (active
              ? "border-transparent text-white " + (platform === "instagram" ? "bg-pink-700" : "bg-blue-700")
              : active === false
                ? "border-border bg-muted text-zinc-300"
                : "border-dashed border-zinc-500 bg-card text-zinc-400")
          }
        >
          <PlatformMark
            platform={platform}
            background={active ? "transparent" : undefined}
            className={
              (detailed ? "size-4 shrink-0 " : "size-3.5 ") +
              (active ? "" : "grayscale dark:brightness-150 ") +
              (!detailed && active === undefined ? "hidden [@container(min-width:4rem)]:block" : "")
            }
          />
          {detailed ? <span>{detail}</span> : <span className="hidden [@container(min-width:10.5rem)]:inline">{label}</span>}
          {active === undefined ? (
            <span aria-hidden className={detailed ? "ml-auto" : ""}>
              ?
            </span>
          ) : active ? (
            <Check
              aria-hidden
              className={detailed ? "ml-auto size-4 shrink-0" : "hidden size-3.5 [@container(min-width:4rem)]:block"}
              strokeWidth={3}
            />
          ) : (
            !detailed && (
              <Minus
                aria-hidden
                className="hidden size-3.5 [@container(min-width:4rem)]:block [@container(min-width:10.5rem)]:!hidden"
                strokeWidth={3}
              />
            )
          )}
        </span>
      ))}
    </span>
  );
}
