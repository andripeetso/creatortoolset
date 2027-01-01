import { Badge } from "@/components/ui/badge";
import { Film } from "lucide-react";
import type { CalendarPost } from "@contracts/social";
import { calendarCover } from "./planning";

export function CalendarArt({ post, className }: { post: CalendarPost; className: string }) {
  const src = calendarCover(post);
  return (
    <span className={"relative shrink-0 overflow-hidden rounded-md bg-muted text-muted-foreground " + className}>
      <Film aria-hidden className="absolute inset-0 m-auto size-4" />
      {src && <img draggable={false} key={src} alt="" loading="lazy" src={src} referrerPolicy="no-referrer"
        className="absolute inset-0 size-full object-cover" onError={e => { e.currentTarget.hidden = true; }} />}
    </span>
  );
}

export function TrialBadge({ published = false }: { published?: boolean }) {
  return (
    <Badge className="rounded bg-teal-700 px-1.5 py-0.5 text-[11px] font-semibold leading-3 text-white dark:bg-teal-300 dark:text-teal-950">
      {published && <span aria-hidden>✓</span>}Trial
    </Badge>
  );
}
