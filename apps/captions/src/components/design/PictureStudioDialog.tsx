import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { useMe } from "@/lib/auth";
import { useSetup } from "@/lib/setup";
import { Check, Download, Eye, Layers, Plus, RotateCcw, Scissors, X } from "lucide-react";
import {
  NB3_ASPECT_RATIOS,
  nearestAspectRatio,
  type Design,
  type Nb3AspectRatio,
  type Nb3GenSize,
  type PictureEditAnswer,
  type PictureGenerateAnswer,
  type SplitAnswer,
} from "@contracts/design";
import { CtMark } from "@/components/CtMark";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { CHECKS } from "@/components/design/ColourPicker";
import { MaskCanvas, type MaskCanvasHandle } from "@/components/design/MaskCanvas";
import { cutOutPicture, deleteDesignPicture, editDesignPicture, generateDesignPicture, pictureUrl, splitPicture, type SendError } from "@/lib/designs";
import { downloadBlob } from "@/lib/download";
import { cn } from "@/lib/utils";

export type PictureStudioMode = "generate" | "edit" | "extract" | "split";

const GEN_SIZES: readonly Nb3GenSize[] = ["1K", "2K", "4K"];
const MAX_REFS = 14;

const normalizeHex = (raw: string): string | null => {
  const m = raw.trim().replace(/^#/, "").match(/^([0-9a-f]{6})$/i);
  return m ? `#${m[1]!.toUpperCase()}` : null;
};

const MODE_COPY: Record<PictureStudioMode, { title: string; description: string }> = {
  generate: {
    title: "Generate picture",
    description: "Create a picture, transparent cutout, or layered SVG with Nano Banana 3",
  },
  edit: {
    title: "Edit picture",
    description: "Describe edits or paint a mask over the exact region to change",
  },
  extract: {
    title: "Extract object",
    description: "Isolate a specific object onto a transparent background",
  },
  split: {
    title: "Layer split",
    description: "Separate the picture into a clean background, transparent foreground layers, and editable text",
  },
};

function SizeTierPicker({ value, disabled, onChange }: { value: Nb3GenSize; disabled: boolean; onChange: (s: Nb3GenSize) => void }) {
  return (
    <div className="inline-flex rounded-md border border-border p-0.5 text-xs">
      {GEN_SIZES.map((s) => (
        <button
          key={s}
          type="button"
          disabled={disabled}
          onClick={() => onChange(s)}
          className={cn(
            "rounded-sm px-2 py-0.5 transition",
            value === s ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground",
          )}
        >
          {s}
        </button>
      ))}
    </div>
  );
}

function PaletteAndRefs({
  designId,
  brandPalette,
  selectedHex,
  onToggleHex,
  onAddHex,
  otherPictures,
  references,
  onToggleRef,
  onClearRefs,
}: {
  designId: string;
  brandPalette: readonly string[];
  selectedHex: readonly string[];
  onToggleHex: (hex: string) => void;
  onAddHex: (hex: string) => void;
  otherPictures: readonly string[];
  references: readonly string[];
  onToggleRef: (pid: string) => void;
  onClearRefs: () => void;
}) {
  const [customHex, setCustomHex] = useState("");
  const submitHex = () => {
    const n = normalizeHex(customHex);
    if (!n) return;
    onAddHex(n);
    setCustomHex("");
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-muted-foreground">Brand colours (optional)</span>
        <div className="flex flex-wrap items-center gap-1.5">
          {brandPalette.map((hex) => {
            const on = selectedHex.includes(hex);
            return (
              <button
                key={hex}
                type="button"
                onClick={() => onToggleHex(hex)}
                title={hex}
                className={cn(
                  "flex h-6 items-center gap-1 rounded-md border px-1.5 text-[11px] font-mono transition",
                  on ? "border-violet-500 bg-violet-500/10 text-foreground" : "border-border hover:bg-muted/60",
                )}
              >
                <span className="h-3 w-3 rounded-xs border border-black/15" style={{ background: hex }} />
                {hex}
              </button>
            );
          })}
          {selectedHex
            .filter((h) => !brandPalette.includes(h))
            .map((hex) => (
              <button
                key={hex}
                type="button"
                onClick={() => onToggleHex(hex)}
                className="flex h-6 items-center gap-1 rounded-md border border-violet-500 bg-violet-500/10 px-1.5 text-[11px] font-mono"
              >
                <span className="h-3 w-3 rounded-xs border border-black/15" style={{ background: hex }} />
                {hex}
                <X className="h-2.5 w-2.5" />
              </button>
            ))}
          <div className="flex items-center gap-1">
            <input
              value={customHex}
              onChange={(e) => setCustomHex(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  submitHex();
                }
              }}
              placeholder="#RRGGBB"
              maxLength={7}
              aria-label="Add HEX colour"
              className="h-6 w-20 rounded-md border border-border bg-transparent px-1.5 text-[11px] font-mono outline-none focus:border-violet-500"
            />
            <button type="button" onClick={submitHex} aria-label="Add colour" className="flex h-6 w-6 items-center justify-center rounded-md border border-border hover:bg-muted/60">
              <Plus className="h-3 w-3" />
            </button>
          </div>
        </div>
      </div>

      {otherPictures.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Reference pictures ({references.length}/{MAX_REFS})
            </span>
            {references.length > 0 && (
              <button type="button" onClick={onClearRefs} className="text-[11px] text-muted-foreground hover:text-foreground">
                Clear
              </button>
            )}
          </div>
          <div className="flex gap-1.5 overflow-x-auto pb-1">
            {otherPictures.map((pid) => {
              const on = references.includes(pid);
              return (
                <button
                  key={pid}
                  type="button"
                  onClick={() => onToggleRef(pid)}
                  aria-pressed={on}
                  className={cn(
                    "relative h-12 w-12 shrink-0 overflow-hidden rounded-md border transition",
                    on ? "border-violet-500 ring-2 ring-violet-500/40" : "border-border opacity-80 hover:opacity-100",
                  )}
                  style={{ background: CHECKS }}
                >
                  <img src={pictureUrl(designId, pid)} alt="" className="h-full w-full object-cover" />
                  {on && (
                    <span className="absolute right-0.5 top-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-violet-600 text-white">
                      <Check className="h-2.5 w-2.5" />
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

interface Props {
  open: boolean;
  mode: PictureStudioMode;
  design: Design;
  /** The picture currently selected on the canvas (required for edit, extract, and split). */
  targetPicture?: string;
  /** Active frame dimensions to pick a sensible default aspect ratio when generating. */
  frameSize?: { w: number; h: number };
  /** Brand / design colours already in use, offered as clickable HEX chips. */
  colours: readonly string[];
  onClose: () => void;
  /** Called after a picture is created/edited/extracted on the server so the parent adds it to design.pictures. */
  onPictureAdded: (pictureIds: string[]) => void;
  /** Called when unplaced preview drafts are discarded so the parent drops them from design.pictures. */
  onPicturesRemoved?: (pictureIds: string[]) => void;
  /** Place a newly generated picture (or layered SVG) onto the canvas. */
  onPlaceGenerated: (answer: PictureGenerateAnswer, transparent: boolean) => void;
  /** Replace the selected image layer's picture non-destructively (keeping `uncut`). */
  onApplyPicture: (pictureId: string) => void;
  /** Apply a layer decomposition result onto the selected image layer. */
  onApplySplit: (answer: SplitAnswer) => void;
}

/**
 * In-app Nano Banana 3 studio for Designer: generate pictures/cutouts/layered SVGs,
 * edit pictures with optional painted mask inpainting and multi-turn iteration,
 * extract specific objects onto transparency, and split pictures into editable layers.
 */
export function PictureStudioDialog({
  open,
  mode,
  design,
  targetPicture,
  frameSize,
  colours,
  onClose,
  onPictureAdded,
  onPicturesRemoved,
  onPlaceGenerated,
  onApplyPicture,
  onApplySplit,
}: Props) {
  const defaultRatio = useMemo(() => nearestAspectRatio(frameSize?.w ?? design.width, frameSize?.h ?? design.height), [frameSize?.w, frameSize?.h, design.width, design.height]);

  // Shared request state
  const [prompt, setPrompt] = useState("");
  const [size, setSize] = useState<Nb3GenSize>("2K");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; needsKey?: boolean } | null>(null);
  // a new picture and a change to one are made by Gemini alone, on the design owner's key: without it, said to the
  // owner before anything is asked for (someone else's design: their key is not known here)
  const have = useSetup((s) => s.view?.have);
  const mine = useMe()?.username === design.owner;
  const noKey = mine && (mode === "generate" || mode === "edit") && !!have && !have.includes("GEMINI_API_KEY");
  const abortRef = useRef<AbortController | null>(null);

  // Unplaced preview drafts created in this session (cleaned up on discard/close so designs don't hit the 60-picture cap)
  const draftIdsRef = useRef<Set<string>>(new Set());

  // Generate state
  const [kind, setKind] = useState<"picture" | "cutout" | "svg">("picture");
  const [aspectRatio, setAspectRatio] = useState<Nb3AspectRatio>(defaultRatio);
  const [genResult, setGenResult] = useState<PictureGenerateAnswer | null>(null);

  // Edit state
  const [keepTransparent, setKeepTransparent] = useState(false);
  const [editResult, setEditResult] = useState<PictureEditAnswer | null>(null);
  const [showOriginal, setShowOriginal] = useState(false);
  const [hasMask, setHasMask] = useState(false);
  const maskRef = useRef<MaskCanvasHandle | null>(null);

  // Shared brand HEX colours & reference pictures
  const [selectedHex, setSelectedHex] = useState<string[]>([]);
  const [references, setReferences] = useState<string[]>([]);

  // Extract & split state
  const [subject, setSubject] = useState("");
  const [keepPosition, setKeepPosition] = useState(true);
  const [extractResultId, setExtractResultId] = useState<string | null>(null);
  const [splitObjects, setSplitObjects] = useState("");
  const [extractText, setExtractText] = useState(true);

  const onRemovedRef = useRef(onPicturesRemoved);
  onRemovedRef.current = onPicturesRemoved;

  const discardDrafts = useCallback(
    (keep: readonly string[] = []) => {
      const keepSet = new Set(keep);
      const stale = [...draftIdsRef.current].filter((id) => !keepSet.has(id));
      draftIdsRef.current.clear();
      if (!stale.length) return;
      onRemovedRef.current?.(stale);
      void Promise.allSettled(stale.map((pid) => deleteDesignPicture(design.id, pid)));
    },
    [design.id],
  );

  const recordDrafts = (ids: string[]) => {
    for (const id of ids) draftIdsRef.current.add(id);
    onPictureAdded(ids);
  };

  const brandPalette = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    const add = (c?: string) => {
      const n = c ? normalizeHex(c.slice(0, 7)) : null;
      if (n && !seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
    };
    for (const s of Object.values(design.styles?.colors ?? {})) add(s.color);
    for (const c of colours) add(c);
    return out.slice(0, 12);
  }, [design.styles?.colors, colours]);

  // Reset form state whenever dialog opens or switches mode/target
  useEffect(() => {
    if (!open) {
      abortRef.current?.abort();
      abortRef.current = null;
      setBusy(false);
      discardDrafts();
      return;
    }
    setPrompt("");
    setSize("2K");
    setError(null);
    setKind("picture");
    setAspectRatio(defaultRatio);
    setGenResult(null);
    setKeepTransparent(false);
    setEditResult(null);
    setShowOriginal(false);
    setHasMask(false);
    setSelectedHex([]);
    setReferences([]);
    setSubject("");
    setKeepPosition(true);
    setExtractResultId(null);
    setSplitObjects("");
    setExtractText(true);
  }, [open, mode, targetPicture, defaultRatio, discardDrafts]);

  useEffect(
    () => () => {
      abortRef.current?.abort();
      discardDrafts();
    },
    [discardDrafts],
  );

  const toggleHex = (hex: string) =>
    setSelectedHex((prev) => (prev.includes(hex) ? prev.filter((x) => x !== hex) : [...prev, hex].slice(0, 8)));

  const addHex = (hex: string) =>
    setSelectedHex((prev) => (prev.includes(hex) ? prev : [...prev, hex].slice(0, 8)));

  const toggleRef = (pid: string) =>
    setReferences((prev) => (prev.includes(pid) ? prev.filter((x) => x !== pid) : prev.length < MAX_REFS ? [...prev, pid] : prev));

  const startCall = () => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setBusy(true);
    setError(null);
    return ctrl;
  };

  const handleError = (e: unknown, ctrl: AbortController) => {
    if (ctrl.signal.aborted) return;
    const err = e as SendError;
    setError({ text: err.message || "Request failed", needsKey: err.code === "needs_key" });
  };

  const runGenerate = async () => {
    const trimmed = prompt.trim();
    if (!trimmed || busy) return;
    const ctrl = startCall();
    try {
      const answer = await generateDesignPicture(
        design.id,
        {
          prompt: trimmed,
          transparent: kind === "cutout",
          svg: kind === "svg",
          aspectRatio,
          size,
          ...(references.length ? { references } : {}),
          ...(selectedHex.length ? { hexColors: selectedHex } : {}),
          ...(genResult?.interactionId && kind !== "svg" ? { previousInteractionId: genResult.interactionId } : {}),
        },
        ctrl.signal,
      );
      if (ctrl.signal.aborted) return;
      recordDrafts([
        answer.id,
        ...(answer.svg?.background ? [answer.svg.background] : []),
        ...(answer.svg?.pieces.map((p) => p.picture) ?? []),
      ]);
      setGenResult(answer);
      setPrompt("");
    } catch (e) {
      handleError(e, ctrl);
    } finally {
      if (abortRef.current === ctrl) setBusy(false);
    }
  };

  const runEdit = async () => {
    const trimmed = prompt.trim();
    if (!trimmed || !targetPicture || busy) return;
    const ctrl = startCall();
    try {
      const sourceId = editResult?.id ?? targetPicture;
      const mask = editResult ? undefined : maskRef.current?.exportBinaryMask();
      const answer = await editDesignPicture(
        design.id,
        sourceId,
        {
          prompt: trimmed,
          ...(mask ? { mask } : {}),
          transparent: keepTransparent,
          size,
          ...(references.length ? { references } : {}),
          ...(selectedHex.length ? { hexColors: selectedHex } : {}),
          ...(editResult?.interactionId ? { previousInteractionId: editResult.interactionId } : {}),
        },
        ctrl.signal,
      );
      if (ctrl.signal.aborted) return;
      recordDrafts([answer.id]);
      setEditResult(answer);
      setShowOriginal(false);
      maskRef.current?.clear();
      setPrompt("");
    } catch (e) {
      handleError(e, ctrl);
    } finally {
      if (abortRef.current === ctrl) setBusy(false);
    }
  };

  const runExtract = async () => {
    if (!targetPicture || busy) return;
    const ctrl = startCall();
    try {
      const id = await cutOutPicture(
        design.id,
        targetPicture,
        { engine: "gemini", ...(subject.trim() ? { subject: subject.trim() } : {}), keepPosition },
        ctrl.signal,
      );
      if (ctrl.signal.aborted) return;
      recordDrafts([id]);
      setExtractResultId(id);
    } catch (e) {
      handleError(e, ctrl);
    } finally {
      if (abortRef.current === ctrl) setBusy(false);
    }
  };

  const runSplit = async () => {
    if (!targetPicture || busy) return;
    const ctrl = startCall();
    try {
      const layers = splitObjects.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
      const answer = await splitPicture(
        design.id,
        targetPicture,
        { engine: "gemini", ...(layers.length ? { layers } : {}), extractText, size },
        ctrl.signal,
      );
      if (ctrl.signal.aborted) return;
      onPictureAdded([answer.background, ...answer.pieces.map((p) => p.picture)]);
      onApplySplit(answer);
      onClose();
    } catch (e) {
      handleError(e, ctrl);
    } finally {
      if (abortRef.current === ctrl) setBusy(false);
    }
  };

  const otherPictures = useMemo(
    () => design.pictures.filter((p) => p !== targetPicture && !draftIdsRef.current.has(p)).slice(-24).reverse(),
    [design.pictures, targetPicture],
  );

  const currentEditUrl = targetPicture ? pictureUrl(design.id, editResult && !showOriginal ? editResult.id : targetPicture) : null;
  const { title, description } = MODE_COPY[mode];

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <CtMark className="size-4 text-violet-500" />
            {title}
          </DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        {mode === "generate" && (
          <div className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex rounded-md border border-border p-0.5 text-xs">
                {(
                  [
                    ["picture", "Picture"],
                    ["cutout", "Transparent cutout"],
                    ["svg", "Layered SVG"],
                  ] as const
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      discardDrafts();
                      setKind(k);
                      setGenResult(null);
                    }}
                    className={cn(
                      "rounded-sm px-2.5 py-1 transition",
                      kind === k ? "bg-violet-600 text-white" : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-2 text-xs">
                <label className="flex items-center gap-1.5">
                  <span className="text-muted-foreground">Ratio</span>
                  <select
                    aria-label="Aspect ratio"
                    value={aspectRatio}
                    disabled={busy || !!genResult?.interactionId}
                    onChange={(e) => setAspectRatio(e.target.value as Nb3AspectRatio)}
                    className="h-7 rounded-md border border-border bg-background px-2 text-xs outline-none focus:border-violet-500 disabled:opacity-50"
                  >
                    {NB3_ASPECT_RATIOS.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                </label>
                <SizeTierPicker value={size} disabled={busy} onChange={setSize} />
              </div>
            </div>

            {genResult && (
              <div className="flex flex-col gap-2">
                <div className="relative flex max-h-[340px] items-center justify-center overflow-hidden rounded-lg border border-border p-2" style={{ background: CHECKS }}>
                  <img src={pictureUrl(design.id, genResult.id)} alt="Generated preview" className="max-h-[320px] max-w-full rounded object-contain" />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                  <div className="flex items-center gap-3">
                    {genResult.width && genResult.height && (
                      <span>
                        {genResult.width} × {genResult.height} px
                      </span>
                    )}
                    {genResult.svg && (
                      <span>
                        {[
                          genResult.svg.drawing ? "vector art" : null,
                          genResult.svg.pieces.length ? `${genResult.svg.pieces.length} raster ${genResult.svg.pieces.length === 1 ? "layer" : "layers"}` : null,
                          genResult.svg.lines.length ? `${genResult.svg.lines.length} text ${genResult.svg.lines.length === 1 ? "line" : "lines"}` : null,
                        ]
                          .filter(Boolean)
                          .join(" · ") || "Flattened preview"}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    {genResult.svg?.rawSvg && (
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-7 text-xs"
                        onClick={() => downloadBlob("generated-graphic.svg", new Blob([genResult.svg!.rawSvg], { type: "image/svg+xml" }))}
                      >
                        <Download className="h-3.5 w-3.5" />
                        Download SVG
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 text-xs"
                      onClick={() => {
                        discardDrafts();
                        setGenResult(null);
                      }}
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      Start fresh
                    </Button>
                  </div>
                </div>
              </div>
            )}

            <textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  void runGenerate();
                }
              }}
              rows={3}
              disabled={busy}
              placeholder={
                genResult?.interactionId && kind !== "svg"
                  ? "Describe a follow-up adjustment to refine this picture"
                  : kind === "cutout"
                    ? "Describe the subject, sticker, or prop on a transparent background"
                    : kind === "svg"
                      ? "Describe the poster, badge, icon, or graphic with text and vector shapes"
                      : "Describe the scene, lighting, composition, and typography"
              }
              aria-label="Prompt"
              className="w-full resize-none rounded-md border border-border bg-transparent p-2.5 text-sm outline-none focus:border-violet-500 disabled:opacity-50"
            />

            <PaletteAndRefs
              designId={design.id}
              brandPalette={brandPalette}
              selectedHex={selectedHex}
              onToggleHex={toggleHex}
              onAddHex={addHex}
              otherPictures={otherPictures}
              references={references}
              onToggleRef={toggleRef}
              onClearRefs={() => setReferences([])}
            />
          </div>
        )}

        {mode === "edit" && targetPicture && currentEditUrl && (
          <div className="flex flex-col gap-4">
            <MaskCanvas
              ref={maskRef}
              imageUrl={currentEditUrl}
              paintable={!editResult}
              disabled={busy}
              hasMask={hasMask}
              onHasMaskChange={setHasMask}
              toolbarRight={<SizeTierPicker value={size} disabled={busy} onChange={setSize} />}
              toolbarWhenLocked={
                <div className="flex items-center gap-2">
                  <Button type="button" size="sm" variant="outline" className="h-7 text-xs" onClick={() => setShowOriginal((v) => !v)}>
                    <Eye className="h-3.5 w-3.5" />
                    {showOriginal ? "Show edited" : "Compare original"}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-7 text-xs"
                    onClick={() => {
                      discardDrafts();
                      setEditResult(null);
                      setShowOriginal(false);
                    }}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Start over
                  </Button>
                </div>
              }
            />

            <textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  void runEdit();
                }
              }}
              rows={2}
              disabled={busy}
              placeholder={
                editResult
                  ? "Describe a follow-up edit"
                  : hasMask
                    ? "Describe what should replace the painted region"
                    : "Describe the edit, relighting, or HEX recolouring"
              }
              aria-label="Edit instruction"
              className="w-full resize-none rounded-md border border-border bg-transparent p-2.5 text-sm outline-none focus:border-violet-500 disabled:opacity-50"
            />

            <label className="flex items-center gap-2 text-xs">
              <Checkbox checked={keepTransparent} disabled={busy} onCheckedChange={(v) => setKeepTransparent(v === true)} />
              <span>Keep transparent background</span>
            </label>

            <PaletteAndRefs
              designId={design.id}
              brandPalette={brandPalette}
              selectedHex={selectedHex}
              onToggleHex={toggleHex}
              onAddHex={addHex}
              otherPictures={otherPictures}
              references={references}
              onToggleRef={toggleRef}
              onClearRefs={() => setReferences([])}
            />
          </div>
        )}

        {mode === "extract" && targetPicture && (
          <div className="flex flex-col gap-4">
            <div className="flex max-h-[300px] items-center justify-center overflow-hidden rounded-lg border border-border p-2" style={{ background: CHECKS }}>
              <img src={pictureUrl(design.id, extractResultId ?? targetPicture)} alt="Object extraction preview" className="max-h-[280px] max-w-full rounded object-contain" />
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="nb3-subject" className="text-xs font-medium text-muted-foreground">
                Object to extract (leave blank for main subject)
              </label>
              <input
                id="nb3-subject"
                value={subject}
                disabled={busy}
                onChange={(e) => setSubject(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void runExtract();
                  }
                }}
                placeholder="e.g. the red sneaker, the person on the left, the coffee cup"
                className="h-9 rounded-md border border-border bg-transparent px-3 text-sm outline-none focus:border-violet-500 disabled:opacity-50"
              />
            </div>

            <label className="flex items-center gap-2 text-xs">
              <Checkbox checked={keepPosition} disabled={busy} onCheckedChange={(v) => setKeepPosition(v === true)} />
              <span>Keep original position in the frame</span>
            </label>
          </div>
        )}

        {mode === "split" && targetPicture && (
          <div className="flex flex-col gap-4">
            <div className="flex max-h-[260px] items-center justify-center overflow-hidden rounded-lg border border-border p-2" style={{ background: CHECKS }}>
              <img src={pictureUrl(design.id, targetPicture)} alt="Picture to split" className="max-h-[240px] max-w-full rounded object-contain" />
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="nb3-split-objects" className="text-xs font-medium text-muted-foreground">
                Foreground objects to separate (optional, comma-separated)
              </label>
              <input
                id="nb3-split-objects"
                value={splitObjects}
                disabled={busy}
                onChange={(e) => setSplitObjects(e.target.value)}
                placeholder="Leave blank to detect objects automatically"
                className="h-9 rounded-md border border-border bg-transparent px-3 text-sm outline-none focus:border-violet-500 disabled:opacity-50"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex items-center gap-2 text-xs">
                <Checkbox checked={extractText} disabled={busy} onCheckedChange={(v) => setExtractText(v === true)} />
                <span>Extract editable text layers</span>
              </label>
              <SizeTierPicker value={size} disabled={busy} onChange={setSize} />
            </div>
          </div>
        )}

        {noKey && !error && (
          <div className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2 text-xs text-muted-foreground">
            <span>Needs Gemini API key</span>
            <Button size="sm" variant="outline" className="h-7 shrink-0 text-xs" asChild onClick={onClose}>
              <Link to="/settings/keys#api-key-GEMINI_API_KEY">Open API keys</Link>
            </Button>
          </div>
        )}

        {error && (
          <div role="alert" className="flex items-center justify-between gap-2 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300">
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{error.text}</span>
            {error.needsKey && (
              <Button size="sm" variant="outline" className="h-7 shrink-0 text-xs" asChild onClick={onClose}>
                <Link to="/settings/keys#api-key-GEMINI_API_KEY">Open API keys</Link>
              </Button>
            )}
          </div>
        )}

        <DialogFooter className="gap-2">
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              if (busy) {
                abortRef.current?.abort();
                setBusy(false);
              } else {
                onClose();
              }
            }}
          >
            {busy ? "Stop" : "Cancel"}
          </Button>

          {mode === "generate" && (
            <>
              <Button type="button" variant={genResult ? "outline" : "default"} disabled={busy || !prompt.trim()} onClick={() => void runGenerate()}>
                <CtMark className="size-3.5" />
                {busy ? "Working…" : genResult?.interactionId && kind !== "svg" ? "Refine" : "Generate"}
              </Button>
              {genResult && (
                <Button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    const keep = [
                      genResult.id,
                      ...(genResult.svg?.background ? [genResult.svg.background] : []),
                      ...(genResult.svg?.pieces.map((p) => p.picture) ?? []),
                    ];
                    discardDrafts(keep);
                    onPlaceGenerated(genResult, kind === "cutout");
                    onClose();
                  }}
                >
                  {genResult.svg ? "Place layers" : "Add to frame"}
                </Button>
              )}
            </>
          )}

          {mode === "edit" && (
            <>
              <Button type="button" variant={editResult ? "outline" : "default"} disabled={busy || !prompt.trim()} onClick={() => void runEdit()}>
                <CtMark className="size-3.5" />
                {busy ? "Working…" : editResult ? "Refine" : "Edit picture"}
              </Button>
              {editResult && (
                <Button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    discardDrafts([editResult.id]);
                    onApplyPicture(editResult.id);
                    onClose();
                  }}
                >
                  Apply to layer
                </Button>
              )}
            </>
          )}

          {mode === "extract" && (
            <>
              <Button type="button" variant={extractResultId ? "outline" : "default"} disabled={busy} onClick={() => void runExtract()}>
                <Scissors className="h-3.5 w-3.5" />
                {busy ? "Working…" : extractResultId ? "Retry" : "Extract object"}
              </Button>
              {extractResultId && (
                <Button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    discardDrafts([extractResultId]);
                    onApplyPicture(extractResultId);
                    onClose();
                  }}
                >
                  Apply to layer
                </Button>
              )}
            </>
          )}

          {mode === "split" && (
            <Button type="button" disabled={busy} onClick={() => void runSplit()}>
              <Layers className="h-3.5 w-3.5" />
              {busy ? "Working…" : "Split into layers"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
