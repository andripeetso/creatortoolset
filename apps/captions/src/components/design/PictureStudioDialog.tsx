import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { Brush, Check, Download, Eraser, Eye, Layers, Plus, RotateCcw, Scissors, X } from "lucide-react";
import {
  NB3_ASPECT_RATIOS,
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
import { cutOutPicture, editDesignPicture, generateDesignPicture, pictureUrl, splitPicture, type SendError } from "@/lib/designs";
import { downloadBlob } from "@/lib/download";
import { cn } from "@/lib/utils";

export type PictureStudioMode = "generate" | "edit" | "extract" | "split";

const GEN_SIZES: readonly Nb3GenSize[] = ["1K", "2K", "4K"];
const MAX_REFS = 14;

/** Nearest supported Nano Banana 3 aspect ratio for a frame or box. */
function nearestRatio(w: number, h: number): Nb3AspectRatio {
  if (!w || !h) return "1:1";
  const target = w / h;
  let best: Nb3AspectRatio = "1:1";
  let diff = Infinity;
  for (const r of NB3_ASPECT_RATIOS) {
    const [rw, rh] = r.split(":").map(Number);
    const d = Math.abs(Math.log(target / (rw! / rh!)));
    if (d < diff) {
      diff = d;
      best = r;
    }
  }
  return best;
}

const normalizeHex = (raw: string): string | null => {
  const m = raw.trim().replace(/^#/, "").match(/^([0-9a-f]{6})$/i);
  return m ? `#${m[1]!.toUpperCase()}` : null;
};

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
  onPlaceGenerated,
  onApplyPicture,
  onApplySplit,
}: Props) {
  const defaultRatio = useMemo(() => nearestRatio(frameSize?.w ?? design.width, frameSize?.h ?? design.height), [frameSize?.w, frameSize?.h, design.width, design.height]);

  // Shared request state
  const [prompt, setPrompt] = useState("");
  const [size, setSize] = useState<Nb3GenSize>("2K");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; needsKey?: boolean } | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Generate options
  const [kind, setKind] = useState<"picture" | "cutout" | "svg">("picture");
  const [aspectRatio, setAspectRatio] = useState<Nb3AspectRatio>(defaultRatio);
  const [genResult, setGenResult] = useState<PictureGenerateAnswer | null>(null);

  // Edit options & mask painter state
  const [keepTransparent, setKeepTransparent] = useState(false);
  const [editResult, setEditResult] = useState<PictureEditAnswer | null>(null);
  const [showOriginal, setShowOriginal] = useState(false);
  const [brushMode, setBrushMode] = useState<"paint" | "erase">("paint");
  const [brushSize, setBrushSize] = useState(48);
  const [hasMask, setHasMask] = useState(false);
  const [imgDims, setImgDims] = useState<{ w: number; h: number } | null>(null);
  const maskCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawingRef = useRef<{ active: boolean; lastX: number; lastY: number }>({ active: false, lastX: 0, lastY: 0 });

  // Brand HEX colours & design reference pictures (shared by generate & edit)
  const [selectedHex, setSelectedHex] = useState<string[]>([]);
  const [customHex, setCustomHex] = useState("");
  const [references, setReferences] = useState<string[]>([]);

  // Extract object options
  const [subject, setSubject] = useState("");
  const [keepPosition, setKeepPosition] = useState(true);
  const [extractResultId, setExtractResultId] = useState<string | null>(null);

  // Split options
  const [splitObjects, setSplitObjects] = useState("");
  const [extractText, setExtractText] = useState(true);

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
    setBrushMode("paint");
    setHasMask(false);
    setImgDims(null);
    setSelectedHex([]);
    setCustomHex("");
    setReferences([]);
    setSubject("");
    setKeepPosition(true);
    setExtractResultId(null);
    setSplitObjects("");
    setExtractText(true);
  }, [open, mode, targetPicture, defaultRatio]);

  // Abort on unmount
  useEffect(() => () => abortRef.current?.abort(), []);

  const clearMask = () => {
    const c = maskCanvasRef.current;
    if (c) c.getContext("2d")?.clearRect(0, 0, c.width, c.height);
    setHasMask(false);
  };

  /** Export painted strokes as a lossless binary white-on-black PNG (base64, no data URL prefix). */
  const exportBinaryMask = (): string | undefined => {
    const c = maskCanvasRef.current;
    if (!c || !hasMask || !c.width || !c.height) return undefined;
    const srcCtx = c.getContext("2d");
    if (!srcCtx) return undefined;
    const out = document.createElement("canvas");
    out.width = c.width;
    out.height = c.height;
    const outCtx = out.getContext("2d");
    if (!outCtx) return undefined;
    const src = srcCtx.getImageData(0, 0, c.width, c.height);
    const dst = outCtx.createImageData(c.width, c.height);
    const s = src.data;
    const d = dst.data;
    let painted = false;
    for (let i = 0; i < s.length; i += 4) {
      const on = s[i + 3]! > 0;
      if (on) painted = true;
      const v = on ? 255 : 0;
      d[i] = v;
      d[i + 1] = v;
      d[i + 2] = v;
      d[i + 3] = 255;
    }
    if (!painted) return undefined;
    outCtx.putImageData(dst, 0, 0);
    return out.toDataURL("image/png").split(",")[1];
  };

  const paintAt = (e: React.PointerEvent<HTMLCanvasElement>, start: boolean) => {
    const c = maskCanvasRef.current;
    if (!c || !c.width || !c.height) return;
    const rect = c.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = ((e.clientX - rect.left) / rect.width) * c.width;
    const y = ((e.clientY - rect.top) / rect.height) * c.height;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    // Scale brush radius relative to the natural image dimensions so it feels consistent on any resolution
    const scale = c.width / rect.width;
    const width = Math.max(4, brushSize * scale);
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = width;
    if (brushMode === "erase") {
      ctx.globalCompositeOperation = "destination-out";
      ctx.strokeStyle = "rgba(0,0,0,1)";
      ctx.fillStyle = "rgba(0,0,0,1)";
    } else {
      ctx.globalCompositeOperation = "source-over";
      ctx.strokeStyle = "rgba(139, 92, 246, 0.55)";
      ctx.fillStyle = "rgba(139, 92, 246, 0.55)";
    }
    if (start) {
      ctx.beginPath();
      ctx.arc(x, y, width / 2, 0, Math.PI * 2);
      ctx.fill();
      drawingRef.current = { active: true, lastX: x, lastY: y };
    } else if (drawingRef.current.active) {
      ctx.beginPath();
      ctx.moveTo(drawingRef.current.lastX, drawingRef.current.lastY);
      ctx.lineTo(x, y);
      ctx.stroke();
      drawingRef.current.lastX = x;
      drawingRef.current.lastY = y;
    }
    ctx.restore();
    if (brushMode === "paint") setHasMask(true);
  };

  const toggleHex = (hex: string) =>
    setSelectedHex((prev) => (prev.includes(hex) ? prev.filter((x) => x !== hex) : [...prev, hex].slice(0, 8)));

  const addCustomHex = () => {
    const n = normalizeHex(customHex);
    if (!n) return;
    if (!selectedHex.includes(n)) setSelectedHex((prev) => [...prev, n].slice(0, 8));
    setCustomHex("");
  };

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
      const added = [
        answer.id,
        ...(answer.svg?.background ? [answer.svg.background] : []),
        ...(answer.svg?.pieces.map((p) => p.picture) ?? []),
      ];
      onPictureAdded(added);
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
      const mask = editResult ? undefined : exportBinaryMask();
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
      onPictureAdded([answer.id]);
      setEditResult(answer);
      setShowOriginal(false);
      clearMask();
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
        {
          engine: "gemini",
          ...(subject.trim() ? { subject: subject.trim() } : {}),
          keepPosition,
        },
        ctrl.signal,
      );
      if (ctrl.signal.aborted) return;
      onPictureAdded([id]);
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
      const layers = splitObjects
        .split(/[,\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const answer = await splitPicture(
        design.id,
        targetPicture,
        {
          engine: "gemini",
          ...(layers.length ? { layers } : {}),
          extractText,
          size,
        },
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

  const title =
    mode === "generate"
      ? "Generate picture"
      : mode === "edit"
        ? "Edit picture"
        : mode === "extract"
          ? "Extract object"
          : "Layer split";

  const description =
    mode === "generate"
      ? "Create a picture, transparent cutout, or layered SVG with Nano Banana 3"
      : mode === "edit"
        ? "Describe edits or paint a mask over the exact region to change"
        : mode === "extract"
          ? "Isolate a specific object onto a transparent background"
          : "Separate the picture into a clean background, transparent foreground layers, and editable text";

  const otherPictures = useMemo(
    () => design.pictures.filter((p) => p !== targetPicture).slice(-24).reverse(),
    [design.pictures, targetPicture],
  );

  const renderPaletteAndRefs = () => (
    <div className="flex flex-col gap-3">
      {/* Brand / HEX colours */}
      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-muted-foreground">Brand colours (optional)</span>
        <div className="flex flex-wrap items-center gap-1.5">
          {brandPalette.map((hex) => {
            const on = selectedHex.includes(hex);
            return (
              <button
                key={hex}
                type="button"
                onClick={() => toggleHex(hex)}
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
                onClick={() => toggleHex(hex)}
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
                  addCustomHex();
                }
              }}
              placeholder="#RRGGBB"
              maxLength={7}
              aria-label="Add HEX colour"
              className="h-6 w-20 rounded-md border border-border bg-transparent px-1.5 text-[11px] font-mono outline-none focus:border-violet-500"
            />
            <button
              type="button"
              onClick={addCustomHex}
              aria-label="Add colour"
              className="flex h-6 w-6 items-center justify-center rounded-md border border-border hover:bg-muted/60"
            >
              <Plus className="h-3 w-3" />
            </button>
          </div>
        </div>
      </div>

      {/* Reference pictures from the design */}
      {otherPictures.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">
              Reference pictures ({references.length}/{MAX_REFS})
            </span>
            {references.length > 0 && (
              <button type="button" onClick={() => setReferences([])} className="text-[11px] text-muted-foreground hover:text-foreground">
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
                  onClick={() => toggleRef(pid)}
                  aria-pressed={on}
                  className={cn(
                    "relative h-12 w-12 shrink-0 overflow-hidden rounded-md border transition",
                    on ? "border-violet-500 ring-2 ring-violet-500/40" : "border-border opacity-80 hover:opacity-100",
                  )}
                  style={{ background: CHECKS }}
                >
                  <img src={pictureUrl(design.id, pid)} alt="" className="h-full w-full object-cover" />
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

  const currentEditUrl = targetPicture
    ? pictureUrl(design.id, editResult && !showOriginal ? editResult.id : targetPicture)
    : null;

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

        {/* GENERATE MODE */}
        {mode === "generate" && (
          <div className="flex flex-col gap-4">
            {/* Output kind & controls */}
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
                <div className="inline-flex rounded-md border border-border p-0.5">
                  {GEN_SIZES.map((s) => (
                    <button
                      key={s}
                      type="button"
                      disabled={busy}
                      onClick={() => setSize(s)}
                      className={cn(
                        "rounded-sm px-2 py-0.5 text-xs transition",
                        size === s ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Generated preview */}
            {genResult && (
              <div className="flex flex-col gap-2">
                <div
                  className="relative flex max-h-[340px] items-center justify-center overflow-hidden rounded-lg border border-border p-2"
                  style={{ background: CHECKS }}
                >
                  <img
                    src={pictureUrl(design.id, genResult.id)}
                    alt="Generated preview"
                    className="max-h-[320px] max-w-full rounded object-contain"
                  />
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
                      onClick={() => setGenResult(null)}
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      Start fresh
                    </Button>
                  </div>
                </div>
              </div>
            )}

            {/* Prompt textarea */}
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

            {renderPaletteAndRefs()}
          </div>
        )}

        {/* EDIT MODE (with paint-to-edit mask canvas) */}
        {mode === "edit" && targetPicture && (
          <div className="flex flex-col gap-4">
            {/* Mask painter toolbar */}
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              {!editResult ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant={brushMode === "paint" ? "secondary" : "ghost"}
                    className="h-7 text-xs"
                    disabled={busy}
                    onClick={() => setBrushMode("paint")}
                  >
                    <Brush className="h-3.5 w-3.5" />
                    Paint mask
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={brushMode === "erase" ? "secondary" : "ghost"}
                    className="h-7 text-xs"
                    disabled={busy || !hasMask}
                    onClick={() => setBrushMode("erase")}
                  >
                    <Eraser className="h-3.5 w-3.5" />
                    Erase
                  </Button>
                  <label className="ml-1 flex items-center gap-1.5 text-muted-foreground">
                    <span>Brush</span>
                    <input
                      type="range"
                      min={8}
                      max={120}
                      value={brushSize}
                      disabled={busy}
                      onChange={(e) => setBrushSize(Number(e.target.value))}
                      className="w-20 accent-violet-500"
                    />
                  </label>
                  {hasMask && (
                    <Button type="button" size="sm" variant="ghost" className="h-7 text-xs" disabled={busy} onClick={clearMask}>
                      Clear mask
                    </Button>
                  )}
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs"
                    onClick={() => setShowOriginal((v) => !v)}
                  >
                    <Eye className="h-3.5 w-3.5" />
                    {showOriginal ? "Show edited" : "Compare original"}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-7 text-xs"
                    onClick={() => {
                      setEditResult(null);
                      setShowOriginal(false);
                    }}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Start over
                  </Button>
                </div>
              )}

              <div className="inline-flex rounded-md border border-border p-0.5">
                {GEN_SIZES.map((s) => (
                  <button
                    key={s}
                    type="button"
                    disabled={busy}
                    onClick={() => setSize(s)}
                    className={cn(
                      "rounded-sm px-2 py-0.5 text-xs transition",
                      size === s ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {s}
                  </button>
                ))}
              </div>
            </div>

            {/* Interactive preview + mask canvas */}
            <div
              className="flex max-h-[340px] items-center justify-center overflow-hidden rounded-lg border border-border p-2"
              style={{ background: CHECKS }}
            >
              <div className="relative inline-block max-h-[320px] select-none">
                {currentEditUrl && (
                  <img
                    src={currentEditUrl}
                    alt="Picture to edit"
                    draggable={false}
                    onLoad={(e) => {
                      const el = e.currentTarget;
                      if (!editResult && el.naturalWidth && el.naturalHeight) {
                        setImgDims({ w: el.naturalWidth, h: el.naturalHeight });
                      }
                    }}
                    className="block max-h-[320px] max-w-full rounded object-contain"
                  />
                )}
                {!editResult && imgDims && (
                  <canvas
                    ref={maskCanvasRef}
                    width={imgDims.w}
                    height={imgDims.h}
                    aria-label="Edit mask canvas"
                    onPointerDown={(e) => {
                      if (busy) return;
                      e.currentTarget.setPointerCapture(e.pointerId);
                      paintAt(e, true);
                    }}
                    onPointerMove={(e) => {
                      if (!busy && drawingRef.current.active) paintAt(e, false);
                    }}
                    onPointerUp={() => {
                      drawingRef.current.active = false;
                    }}
                    onPointerCancel={() => {
                      drawingRef.current.active = false;
                    }}
                    className="absolute inset-0 h-full w-full cursor-crosshair touch-none rounded"
                  />
                )}
              </div>
            </div>
            {!editResult && (
              <p className="text-[11px] text-muted-foreground">
                {hasMask
                  ? "Masked edit active: only the shaded area will change"
                  : "Paint over a region to edit only that area, or leave unmarked to edit the whole picture"}
              </p>
            )}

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

            {renderPaletteAndRefs()}
          </div>
        )}

        {/* EXTRACT OBJECT MODE */}
        {mode === "extract" && targetPicture && (
          <div className="flex flex-col gap-4">
            <div
              className="flex max-h-[300px] items-center justify-center overflow-hidden rounded-lg border border-border p-2"
              style={{ background: CHECKS }}
            >
              <img
                src={pictureUrl(design.id, extractResultId ?? targetPicture)}
                alt="Object extraction preview"
                className="max-h-[280px] max-w-full rounded object-contain"
              />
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

        {/* SPLIT INTO LAYERS MODE (Nano Banana 3 layer decomposition) */}
        {mode === "split" && targetPicture && (
          <div className="flex flex-col gap-4">
            <div
              className="flex max-h-[260px] items-center justify-center overflow-hidden rounded-lg border border-border p-2"
              style={{ background: CHECKS }}
            >
              <img
                src={pictureUrl(design.id, targetPicture)}
                alt="Picture to split"
                className="max-h-[240px] max-w-full rounded object-contain"
              />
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
              <div className="inline-flex rounded-md border border-border p-0.5 text-xs">
                {GEN_SIZES.map((s) => (
                  <button
                    key={s}
                    type="button"
                    disabled={busy}
                    onClick={() => setSize(s)}
                    className={cn(
                      "rounded-sm px-2 py-0.5 transition",
                      size === s ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {s}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* Error banner */}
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
              <Button
                type="button"
                variant={genResult ? "outline" : "default"}
                disabled={busy || !prompt.trim()}
                onClick={() => void runGenerate()}
              >
                <CtMark className="size-3.5" />
                {busy ? "Working…" : genResult?.interactionId && kind !== "svg" ? "Refine" : "Generate"}
              </Button>
              {genResult && (
                <Button
                  type="button"
                  disabled={busy}
                  onClick={() => {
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
              <Button
                type="button"
                variant={editResult ? "outline" : "default"}
                disabled={busy || !prompt.trim()}
                onClick={() => void runEdit()}
              >
                <CtMark className="size-3.5" />
                {busy ? "Working…" : editResult ? "Refine" : "Edit picture"}
              </Button>
              {editResult && (
                <Button
                  type="button"
                  disabled={busy}
                  onClick={() => {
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
              <Button
                type="button"
                variant={extractResultId ? "outline" : "default"}
                disabled={busy}
                onClick={() => void runExtract()}
              >
                <Scissors className="h-3.5 w-3.5" />
                {busy ? "Working…" : extractResultId ? "Retry" : "Extract object"}
              </Button>
              {extractResultId && (
                <Button
                  type="button"
                  disabled={busy}
                  onClick={() => {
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
