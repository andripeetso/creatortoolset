import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

/** The create action moves into the empty list until it has its first item. */
export function EmptyCollection({ icon: Icon, label, children }: { icon: LucideIcon; label: string; children: ReactNode }) {
  return (
    <div data-no-ask className="flex select-none flex-col items-center gap-3 rounded-2xl border border-dashed border-zinc-500/25 px-6 py-16 text-center">
      <Icon className="h-8 w-8 text-muted-foreground" />
      <p className="text-sm font-medium">{label}</p>
      {children}
    </div>
  );
}
