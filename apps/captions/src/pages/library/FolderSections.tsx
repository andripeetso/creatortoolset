import { useState, type CSSProperties } from "react";
import { CalendarDays, ChevronDown, Folder, FolderCog } from "lucide-react";
import type { Collection } from "@contracts/library";
import { FolderCard, FolderRow, type FolderProps } from "@/components/browse/Folder";
import { FolderGrid } from "@/components/browse/Grid";
import { cn } from "@/lib/utils";

/** The Gallery keeps folders within reach in one row. When browsing folders, show their contents up front. */
export function FolderSections({ folders, folderProps, columns, list, compact, searching }: {
  folders: Collection[];
  folderProps: (c: Collection) => FolderProps;
  columns?: CSSProperties;
  list: boolean;
  compact: boolean;
  searching: boolean;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const groups = [
    { label: "Folders", icon: Folder, items: folders.filter((c) => !c.shoot && c.kind === "manual" && !c.rule) },
    { label: "Smart folders", icon: FolderCog, items: folders.filter((c) => c.kind === "smart" || c.rule) },
    { label: "Shoots", icon: CalendarDays, items: folders.filter((c) => c.shoot) },
  ].filter((g) => g.items.length);
  const contents = (items: Collection[]) => list ? (
    <div className="flex flex-col gap-1.5">
      {items.map((c) => <FolderRow key={c.id} {...folderProps(c)} />)}
    </div>
  ) : (
    <FolderGrid size="small" columns={columns}>
      {items.map((c) => <FolderCard key={c.id} {...folderProps(c)} covers={(c.covers ?? []).map((src) => ({ src }))} lines={c.sounds} />)}
    </FolderGrid>
  );
  const selected = groups.find((g) => g.label === expanded);
  if (compact) return (
    <>
      <div className="flex flex-wrap gap-2">
        {groups.map(({ label, icon: Icon, items }) => (
          <button key={label} type="button" aria-expanded={expanded === label}
            onClick={() => setExpanded(expanded === label ? null : label)}
            className="flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-sm hover:bg-accent aria-expanded:bg-accent">
            <Icon className="size-4 text-muted-foreground" />
            {label}
            <span className="text-xs tabular-nums text-muted-foreground">{items.length}</span>
            <ChevronDown className={cn("size-3.5 text-muted-foreground", expanded === label && "rotate-180")} />
          </button>
        ))}
      </div>
      {selected && contents(selected.items)}
    </>
  );
  return groups.map(({ label, icon: Icon, items }) => (
    <details key={label} open={searching || label !== "Shoots" || groups.length === 1} className="group/section">
      <summary className="flex cursor-pointer list-none items-center gap-2 py-1 text-sm font-medium [&::-webkit-details-marker]:hidden">
        <Icon className="size-4 text-muted-foreground" />
        {label}
        <span className="text-xs tabular-nums text-muted-foreground">{items.length}</span>
        <ChevronDown className="size-3.5 -rotate-90 text-muted-foreground group-open/section:rotate-0" />
      </summary>
      <div className="pt-2">{contents(items)}</div>
    </details>
  ));
}
