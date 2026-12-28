import { createContext, useContext, useState, useMemo } from "react";
import { instantOf } from "@contracts/automations";
import { Check, ChevronDown, Globe2 } from "lucide-react";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";

export const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
export const ZoneContext = createContext(localZone);
export const zoneName = (value: string) => value.replaceAll("_", " ");
export function publisherClock(zone: string) {
  const formatted = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: zone });
  // Calendar cells are civil dates. Convert at the boundaries, keeping API timestamps absolute.
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  function local(at: number) {
    const { year, month, day, hour, minute } = Object.fromEntries(parts.formatToParts(at).map((p) => [p.type, p.value]));
    return year + "-" + month + "-" + day + "T" + hour + ":" + minute;
  }
  const key = (at: number) => local(at).slice(0, 10);
  function instant(value: string) {
    const wall = Date.parse(value + "Z");
    if (!Number.isFinite(wall)) return NaN;
    const at = instantOf(wall, zone);
    return local(at) === value ? at : NaN;
  }
  return {
    zone,
    local,
    key,
    instant,
    when: (at: number) => formatted.format(at),
    time: (at: number) => local(at).slice(11),
    day: (at: number) => new Date(key(at) + "T12:00"),
    start: (date: string) => (date ? instantOf(Date.parse(date + "T00:00Z"), zone) : NaN),
  };
}
export function useClock() {
  const zone = useContext(ZoneContext);
  return useMemo(() => publisherClock(zone), [zone]);
}

const supported = Intl.supportedValuesOf?.("timeZone") ?? [];
export function ZonePicker({
  value,
  onChange,
  disabled,
  label = "Time zone",
}: {
  value: string;
  onChange: (zone: string) => void;
  disabled?: boolean;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, search] = useState("");
  const term = query.toLowerCase().trim().replaceAll("_", " ");
  const zones = open ? [...new Set([value, localZone, "UTC", ...supported])].filter((z) => zoneName(z).toLowerCase().includes(term)) : [];
  return (
    <Popover
      open={open}
      onOpenChange={(v) => {
        setOpen(v);
        search("");
      }}
    >
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" disabled={disabled} aria-label={label + ", " + zoneName(value)} className="max-w-full">
          <Globe2 />
          <span className="hidden truncate sm:block">{zoneName(value)}</span>
          <span className="max-w-24 truncate sm:hidden">{zoneName(value).split("/").at(-1)}</span>
          <ChevronDown />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 max-w-[92vw] rounded-xl p-2">
        <input
          type="search"
          aria-label="Find a time zone"
          placeholder="Find a city or time zone"
          className="w-full rounded-lg border bg-background px-3 py-2 text-sm"
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        <div className="mt-2 max-h-[min(18rem,45dvh)] overflow-auto">
          {zones.map((z) => (
            <button
              key={z}
              className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-2 text-left text-sm hover:bg-muted aria-pressed:bg-muted"
              aria-pressed={z === value}
              onClick={() => {
                onChange(z);
                setOpen(false);
                search("");
              }}
            >
              {zoneName(z)}
              {z === localZone ? " · Local" : ""}
              {z === value && <Check size={15} />}
            </button>
          ))}
          {!zones.length && <p className="p-3 text-sm text-muted-foreground">No matching time zones</p>}
        </div>
      </PopoverContent>
    </Popover>
  );
}
