import { memo } from "react";
import { canCancelImport, cancelImports, dismissImports, retryImport, useImportQueue, type QueueItem } from "@/lib/import-queue";
import { cn } from "@/lib/utils";
import { Near } from "./Near";
import { ImportOutcome, ImportSummary, outcomeLine, PlaceholderTile, placeholderWide, summaryLine } from "./Placeholders";

/** Only the line and the affected cards need to repaint for bytes, previews and changes of step. */
export function ImportProgress({ libraryId, inFolder, filed }: { libraryId: string; inFolder: (u: QueueItem) => boolean; filed: boolean }) {
  const { items, startedAt, updatedAt, usd } = useImportQueue();
  const uploads = items.filter((u) => u.libraryId === libraryId);
  const line = summaryLine(uploads, startedAt, updatedAt, usd);
  if (line) {
    const cancel = () => cancelImports(uploads.filter(canCancelImport).map((u) => u.key));
    return <ImportSummary line={line} finishing={uploads.some((u) => u.finishing)} onCancelAll={uploads.some(canCancelImport) ? cancel : undefined} />;
  }
  const folder = uploads.filter(inFolder);
  const outcome = outcomeLine(folder, filed);
  if (!outcome) return null;
  return (
    <ImportOutcome
      line={outcome}
      error={folder.some((u) => u.status === "failed")}
      onDismiss={() => dismissImports(folder.filter((u) => u.status === "failed" || u.status === "duplicate").map((u) => u.key))}
    />
  );
}

const ImportCard = memo(function ImportCard({ item, aspect, index }: { item: QueueItem; aspect?: number; index: number }) {
  const wide = aspect !== undefined && placeholderWide(item, aspect);
  const card = () => (
    <PlaceholderTile
      upload={item}
      gallery={aspect !== undefined}
      wide={wide}
      onRetry={() => retryImport(item.key)}
      onCancel={() => cancelImports([item.key])}
      onDismiss={() => dismissImports([item.key])}
    />
  );
  return aspect === undefined ? card() : (
    <Near index={index} className={cn("min-w-0", wide && "col-span-2")} size={{ aspectRatio: wide ? "3 / 2" : "3 / 4" }}>
      {card}
    </Near>
  );
});

export function ImportCards({ visible, aspect }: { visible: (u: QueueItem) => boolean; aspect?: number }) {
  const items = useImportQueue((s) => s.items);
  return items.filter(visible).map((u, i) => <ImportCard key={u.key} item={u} aspect={aspect} index={i} />);
}
