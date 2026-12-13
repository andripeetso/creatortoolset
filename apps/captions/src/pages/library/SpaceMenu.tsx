import { useRef, useState, type ReactNode } from "react";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu";

/**
 * One menu for the grid. Opening a menu builds just that clip's actions, so scrolling doesn't mount and
 * discard hundreds of menu trees. Folders and tabs still handle their own events first.
 */
export function SpaceMenu({ items, clipMenu, className, children }: {
  items: ReactNode;
  clipMenu: (id: string) => ReactNode;
  className?: string;
  children: ReactNode;
}) {
  const target = useRef<string | undefined>(undefined);
  const [clip, setClip] = useState<string>();
  const remember = (e: React.MouseEvent) => {
    target.current = (e.target as Element).closest<HTMLElement>("[data-clip-menu]")?.dataset.clipMenu;
  };
  const content = clip ? clipMenu(clip) : items;
  return (
    <ContextMenu onOpenChange={(open) => setClip(open ? target.current : undefined)}>
      <ContextMenuTrigger asChild onContextMenu={remember} onPointerDown={remember}>
        <div data-space-menu={items ? "" : undefined} className={className}>
          {children}
        </div>
      </ContextMenuTrigger>
      {content && <ContextMenuContent className={clip ? "w-52" : "w-48"}>{content}</ContextMenuContent>}
    </ContextMenu>
  );
}

/** The browser's own menu (Back, Reload) never shows in the library; a text field keeps its own (cut, copy, paste). */
export const noBrowserMenu = (e: React.MouseEvent) => {
  const t = e.target as HTMLElement | null;
  if (!t?.closest?.("input, textarea, [contenteditable=true]")) e.preventDefault();
};
