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
