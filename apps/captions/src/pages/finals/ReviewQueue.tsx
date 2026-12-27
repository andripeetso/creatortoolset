import { memo, useEffect, useRef } from "react";
import { AlertTriangle, Check, Clock, Flag } from "lucide-react";
import { destinationName } from "@contracts/social";
import type { PublishAccount } from "@contracts/publish";
import { cn } from "@/lib/utils";
import { type Row, matches, status, type Filter, audience } from "./review";
import { when } from "../social/shared";

function Status({ row }: { row: Row }) {
  const { decision, sent } = row.entry;
  const attention = !!sent && !!row.warnings.length;
  const Icon = attention ? AlertTriangle : sent || decision === "ready" ? Check : decision === "flag" ? Flag : decision === "later" ? Clock : null;
  return (
    <span
      className={cn(
        "flex items-center gap-1 text-xs",
        attention
          ? "text-amber-700 dark:text-amber-400"
          : sent || decision === "ready"
            ? "text-emerald-700 dark:text-emerald-400"
            : decision === "flag"
              ? "text-amber-700 dark:text-amber-400"
              : "text-muted-foreground",
      )}
    >
      {Icon && <Icon className="size-3" />}
      {status(row)}
    </span>
  );
}

function Thumb({ row }: { row: Row }) {
  return (
    <img
      alt=""
      loading="lazy"
      className="h-12 w-9 shrink-0 rounded bg-muted object-cover"
      src={"/api/library/media/" + encodeURIComponent(row.video.versionId) + "/thumb"}
    />
  );
}

function Issue({ row }: { row: Row }) {
  const problem = row.problems[0] || row.warnings[0];
  return (
    problem && (
      <span className="flex min-w-0 items-center gap-1 text-xs text-amber-700 dark:text-amber-400" title={problem}>
        <AlertTriangle className="size-3 shrink-0" />
        <span className="truncate">{problem}</span>
      </span>
    )
  );
}

type Props = {
  rows: Row[];
  current: string;
  filter: Filter;
  setFilter: (v: Filter) => void;
  onPick: (id: string) => void;
  accounts: PublishAccount[];
  wide: boolean;
};
export const ReviewQueue = memo(function ReviewQueue({ rows, current, filter, setFilter, onPick, accounts, wide }: Props) {
  const here = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    here.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [current, wide, filter]);
  const labels = new Map(accounts.map((a) => [a.key, destinationName(a)]));
  const visible = rows.filter((r) => matches(r, filter));
  return (
    <nav aria-label="Review queue" className={cn("flex min-h-0 min-w-0 flex-col", wide ? "flex-1" : "border-b md:border-r md:border-b-0")}>
      <div className="flex items-center gap-2 px-3 py-2">
        <select
          aria-label="Filter review queue"
          value={filter}
          onChange={(e) => setFilter(e.target.value as Filter)}
          className="min-w-0 flex-1 rounded-md border bg-background px-2 py-1.5 text-sm"
        >
          {(
            [
              ["all", "All videos"],
              ["issues", "Needs attention"],
              ["unchecked", "Unchecked"],
              ["flag", "Flagged"],
              ["later", "Later"],
              ["ready", "Ready"],
              ["sent", "Submitted"],
            ] as const
          ).map(([f, label]) => (
            <option key={f} value={f}>
              {label} ({rows.filter((r) => matches(r, f)).length})
            </option>
          ))}
        </select>
        {!wide && <span className="text-xs text-muted-foreground">↑ ↓</span>}
      </div>
      {!visible.length && <p className="p-4 text-center text-sm text-muted-foreground">No matches</p>}
      {wide ? (
        <div className="min-h-0 overflow-auto">
          <table className="w-full text-left text-sm">
            <thead className="sticky top-0 bg-muted text-xs text-muted-foreground">
              <tr>
                {["Video and cut", "Account and audience", "Publish time", "Review"].map((t) => (
                  <th key={t} className="px-4 py-2 font-medium">
                    {t}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {visible.map((row) => (
                <tr
                  key={row.entry.id}
                  className={cn("cursor-pointer border-b hover:bg-muted", current === row.entry.id && "bg-violet-500/10")}
                  onClick={() => onPick(row.entry.id)}
                >
                  <td className="px-4 py-2">
                    <button className="flex items-center gap-3 text-left" ref={current === row.entry.id ? here : null}>
                      <Thumb row={row} />
                      <span className="font-medium">
                        {row.video.title}
                        <span className="block text-xs font-normal text-muted-foreground">
                          {row.video.label} · {row.cuts.length} {row.cuts.length === 1 ? "cut" : "cuts"}
                        </span>
                        {row.draft.note && <span className="block max-w-72 truncate text-xs font-normal">{row.draft.note}</span>}
                      </span>
                    </button>
                  </td>
                  <td className="px-4 py-2">
                    {row.draft.destinations.map((d) => (
                      <div key={d.account}>
                        {labels.get(d.account) ?? d.handle} · {audience(d.trial)}
                      </div>
                    ))}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2">
                    {row.draft.destinations.map((d) => (
                      <div key={d.account}>{d.at === 0 ? "Now" : d.at ? when(d.at) : "Choose time"}</div>
                    ))}
                  </td>
                  <td className="px-4 py-2">
                    <Status row={row} />
                    <Issue row={row} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="flex min-h-0 gap-1 overflow-auto px-2 pb-2 md:flex-col">
          {visible.map((row) => {
            const selected = row.entry.id === current;
            return (
              <button
                key={row.entry.id}
                ref={selected ? here : null}
                aria-current={selected}
                className={cn(
                  "flex shrink-0 items-center gap-2.5 rounded-lg border p-2 text-left max-md:w-48",
                  selected ? "border-violet-500 bg-violet-500/10" : "border-transparent hover:bg-muted",
                )}
                onClick={() => onPick(row.entry.id)}
              >
                <Thumb row={row} />
                <span className="min-w-0 space-y-0.5">
                  <span title={row.video.title} className="line-clamp-2 break-words text-sm font-medium leading-tight">
                    {row.video.title}
                  </span>
                  <Status row={row} />
                  <Issue row={row} />
                </span>
              </button>
            );
          })}
        </div>
      )}
    </nav>
  );
});
