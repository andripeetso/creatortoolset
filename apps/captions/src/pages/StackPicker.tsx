import { useState } from "react";
import { Search } from "lucide-react";
import type { Piece } from "@contracts/library";
import { ThumbImg } from "@/components/ThumbImg";
import { matches } from "@/components/browse/views";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";

/** Picks the piece whose versions join `into`: found by name, told apart by picture. */
export function StackPicker({ into, pieces, onPick, onClose }: { into: Piece; pieces: { piece: Piece; cover?: string }[]; onPick: (from: Piece) => void; onClose: () => void }) {
  const [find, setFind] = useState("");
  const shown = pieces.filter((p) => p.piece.id !== into.id && matches(find, p.piece.label));
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex max-h-[80dvh] flex-col gap-3 sm:max-w-md" onCloseAutoFocus={(e) => e.preventDefault()}>
        <DialogTitle className="truncate pr-6">Stack into {into.label}</DialogTitle>
        <label className="flex h-9 shrink-0 items-center gap-2 rounded-md border border-zinc-500/30 px-2.5 text-sm focus-within:border-violet-500">
          <Search className="h-4 w-4 shrink-0 text-zinc-500" />
          <input autoFocus aria-label="Search pieces" placeholder="Search pieces" value={find} onChange={(e) => setFind(e.target.value)} className="min-w-0 flex-1 bg-transparent outline-none" />
        </label>
        <div className="-mx-2 h-96 overflow-y-auto">
          {shown.length === 0 && <p className="py-10 text-center text-sm text-zinc-500">No matches</p>}
          {shown.map(({ piece, cover }) => (
            <button
              key={piece.id}
              type="button"
              onClick={() => {
                onClose();
                onPick(piece);
              }}
              className="flex w-full items-center gap-3 rounded-lg px-2 py-1.5 text-left hover:bg-zinc-500/10 focus-visible:bg-zinc-500/10 focus-visible:outline-none"
            >
              <span className="relative block h-11 w-9 shrink-0 overflow-hidden rounded">{cover && <ThumbImg src={cover} lazy className="h-full w-full object-cover" />}</span>
              <span className="min-w-0 flex-1 truncate text-sm">{piece.label}</span>
              <span className="shrink-0 text-xs text-zinc-500">
                {piece.items.length} {piece.items.length === 1 ? "version" : "versions"}
              </span>
            </button>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
