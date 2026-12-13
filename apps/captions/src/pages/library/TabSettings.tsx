import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { AUTOMATIC } from "./SmartFolders";

type Choice = { id: string; label: string; count?: number };

/** Viewing preferences belong to this computer. Pinning a folder changes the shared row. */
export function TabSettingsDialog({
  tabs, folders, hidden, first, onFirst, onShow, onNew, saving, onClose,
}: {
  tabs: Choice[];
  folders: Choice[];
  hidden: string[];
  first?: string;
  onFirst: (id: string) => void;
  onShow: (id: string, on: boolean) => void;
  onNew?: () => void;
  saving?: boolean;
  onClose: () => void;
}) {
  const [search, setSearch] = useState("");
  const visible = [...tabs, ...folders].filter((t) => !hidden.includes(t.id));
  const matches = folders.filter((f) => f.label.toLowerCase().includes(search.trim().toLowerCase()));
  const row = (t: Choice) => {
    const about = AUTOMATIC.find((a) => a.query?.roll === t.id)?.about;
    return (
      <label key={t.id} className="flex items-center justify-between gap-3 py-2 text-sm">
        <span className="min-w-0">
          <span className="block truncate">{t.label}{t.count !== undefined && <span className="ml-2 text-xs tabular-nums text-muted-foreground">{t.count.toLocaleString()}</span>}</span>
          {about && <span className="block text-xs text-muted-foreground">{about}</span>}
        </span>
        <Switch checked={!hidden.includes(t.id)} onCheckedChange={(on) => onShow(t.id, on)} aria-label={t.label} />
      </label>
    );
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent aria-describedby={undefined} className="flex max-h-[85dvh] flex-col gap-3 sm:max-w-md">
        <DialogTitle className="text-base">Tab settings</DialogTitle>
        <div className="min-h-0 overflow-y-auto">
          <label className="flex items-center justify-between gap-3 pb-3 text-sm">
            Open Gallery on
            <select className="max-w-[55%] truncate rounded-md border bg-background px-2 py-1.5"
              value={visible.some((t) => t.id === first) ? first : ""} onChange={(e) => onFirst(e.target.value)}>
              <option value="">First visible tab</option>
              {visible.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
            </select>
          </label>
          <h3 className="border-t pt-3 text-sm font-medium">On this computer</h3>
          {tabs.map(row)}
          {(!!folders.length || onNew) && (
            <div className="mt-2 border-t pt-3">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-medium">Folder tabs</h3>
                {onNew && <Button variant="outline" size="sm" disabled={saving} onClick={onNew}>New tab</Button>}
              </div>
              <p className="my-1 text-xs text-muted-foreground">{onNew ? "Pin a folder for everyone in this library. Unpinning keeps the folder and its clips." : "Show or hide shared tabs on this computer."}</p>
              {folders.length > 0 && <Input type="search" className="mt-2 h-8" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Find a folder" aria-label="Find a folder" />}
              {matches.map(row)}
              {!matches.length && search && <p className="py-3 text-sm text-muted-foreground">No folders found</p>}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
