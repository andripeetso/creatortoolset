import { useLocation, useNavigate } from "react-router";
import { useImportQueue } from "@/lib/import-queue";
import { summaryLine } from "@/pages/library/Placeholders";

/**
 * A Media Library import going in while the person is somewhere else (lib/import-queue.ts): its one line in the top bar,
 * a click away from the Library, where its cards are. Nothing on the Library page itself (its own line is there).
 */
export function ImportIndicator() {
  const { pathname } = useLocation();
  return pathname.startsWith("/library") ? null : <ActiveImportIndicator />;
}

function ActiveImportIndicator() {
  const navigate = useNavigate();
  const line = useImportQueue(({ items, startedAt, updatedAt, usd }) => summaryLine(items, startedAt, updatedAt, usd));
  if (!line) return null;
  return (
    <button
      type="button"
      role="status"
      onClick={() => navigate("/library")}
      className="hidden max-w-[22rem] truncate rounded-full border px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground sm:block"
      title={line}
    >
      {line}
    </button>
  );
}
