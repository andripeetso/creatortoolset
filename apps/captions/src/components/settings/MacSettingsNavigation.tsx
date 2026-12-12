import { useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { ChevronDown } from "lucide-react";
import type { SettingsEntry } from "@/lib/plugin";
import { macSettingsBlocks } from "./mac-settings";

/** The Mac sidebar. A direct link or search result also reveals its page in a folded group. */
export function MacSettingsNavigation({ list, here, searching }: { list: SettingsEntry[]; here: string; searching: boolean }) {
  const nav = useRef<HTMLDivElement>(null);
  const blocks = macSettingsBlocks(list);
  const current = blocks.find((group) => group.items.some((entry) => entry.id === here))?.heading;
  const [folded, setFolded] = useState(() => new Set(
    window.innerHeight < 760 ? ["Workspace", "Server", "Tool settings"]
      : window.innerHeight < 940 ? ["Server", "Tool settings"] : ["Tool settings"],
  ));

  useLayoutEffect(() => {
    if (searching) return;
    if (current) setFolded((prev) => {
      if (!prev.has(current)) return prev;
      const next = new Set(prev);
      next.delete(current);
      return next;
    });
    const frame = requestAnimationFrame(() => {
      nav.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [here, current, searching]);

  return (
    <div ref={nav} className="mac-settings-list" hidden={searching}>
      {blocks.map(({ heading, items }) => {
        const group = heading ?? "Other";
        const open = !folded.has(group);
        const selected = current === group;
        return (
          <div key={group}>
            <button
              type="button"
              className="mac-settings-group"
              data-nav-item
              aria-expanded={open}
              tabIndex={selected && !open ? 0 : -1}
              onClick={() => setFolded((prev) => {
                const next = new Set(prev);
                if (next.has(group)) next.delete(group);
                else next.add(group);
                return next;
              })}
            >
              {group}
              <ChevronDown aria-hidden className="size-3.5" />
            </button>
            {open && items.map(({ id, title, icon: Icon }) => (
              <Link
                key={id}
                data-nav-item
                to={`/settings/${id}`}
                replace
                className="mac-settings-link"
                aria-current={here === id ? "page" : undefined}
                tabIndex={here === id ? 0 : -1}
              >
                <Icon className="size-4 shrink-0" aria-hidden />
                <span>{title}</span>
              </Link>
            ))}
          </div>
        );
      })}
    </div>
  );
}
