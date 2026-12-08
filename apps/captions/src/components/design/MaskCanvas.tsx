import { useImperativeHandle, useRef, useState } from "react";
import { Brush, Eraser } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CHECKS } from "@/components/design/ColourPicker";

export interface MaskCanvasHandle {
  /** Export painted strokes as a lossless binary white-on-black PNG (base64, no data URL prefix), or undefined if nothing is painted. */
  exportBinaryMask: () => string | undefined;
  clear: () => void;
}

interface MaskCanvasProps {
  imageUrl: string;
  /** Disable painting overlay (e.g. when viewing an edited result or while a request is in flight). */
  paintable: boolean;
  disabled?: boolean;
  hasMask: boolean;
  onHasMaskChange: (hasMask: boolean) => void;
  ref?: React.Ref<MaskCanvasHandle>;
  /** Extra controls rendered on the right side of the mask toolbar (e.g. size tier picker). */
  toolbarRight?: React.ReactNode;
  /** Custom left-side toolbar when `paintable` is false (e.g. compare original / start over). */
  toolbarWhenLocked?: React.ReactNode;
}

/** Convert an RGBA painted canvas buffer into a strict binary white-on-black RGBA buffer. Returns false when empty. */
export function binarizeMaskData(src: Uint8ClampedArray, dst: Uint8ClampedArray): boolean {
  let painted = false;
  for (let i = 0; i < src.length; i += 4) {
    const on = src[i + 3]! > 0;
    if (on) painted = true;
    const v = on ? 255 : 0;
    dst[i] = v;
    dst[i + 1] = v;
    dst[i + 2] = v;
    dst[i + 3] = 255;
  }
  return painted;
}

/**
 * Interactive paint-to-edit mask canvas for Nano Banana 3 hard-mask inpainting.
 * Renders the picture with a resolution-matched overlay canvas and exports strict binary white-on-black PNG masks.
 */
export function MaskCanvas({
  imageUrl,
  paintable,
  disabled = false,
  hasMask,
  onHasMaskChange,
  ref,
  toolbarRight,
  toolbarWhenLocked,
}: MaskCanvasProps) {
  const [brushMode, setBrushMode] = useState<"paint" | "erase">("paint");
  const [brushSize, setBrushSize] = useState(48);
  const [imgDims, setImgDims] = useState<{ w: number; h: number } | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawingRef = useRef<{ active: boolean; lastX: number; lastY: number }>({ active: false, lastX: 0, lastY: 0 });

  const clear = () => {
    const c = canvasRef.current;
    if (c) c.getContext("2d")?.clearRect(0, 0, c.width, c.height);
    onHasMaskChange(false);
  };

  const exportBinaryMask = (): string | undefined => {
    const c = canvasRef.current;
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
    if (!binarizeMaskData(src.data, dst.data)) return undefined;
    outCtx.putImageData(dst, 0, 0);
    return out.toDataURL("image/png").split(",")[1];
  };

  useImperativeHandle(ref, () => ({ exportBinaryMask, clear }));

  const paintAt = (e: React.PointerEvent<HTMLCanvasElement>, start: boolean) => {
    const c = canvasRef.current;
    if (!c || !c.width || !c.height) return;
    const rect = c.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = ((e.clientX - rect.left) / rect.width) * c.width;
    const y = ((e.clientY - rect.top) / rect.height) * c.height;
    const ctx = c.getContext("2d");
    if (!ctx) return;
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
    if (brushMode === "paint") onHasMaskChange(true);
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        {paintable ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <Button type="button" size="sm" variant={brushMode === "paint" ? "secondary" : "ghost"} className="h-7 text-xs" disabled={disabled} onClick={() => setBrushMode("paint")}>
              <Brush className="h-3.5 w-3.5" />
              Paint mask
            </Button>
            <Button type="button" size="sm" variant={brushMode === "erase" ? "secondary" : "ghost"} className="h-7 text-xs" disabled={disabled || !hasMask} onClick={() => setBrushMode("erase")}>
              <Eraser className="h-3.5 w-3.5" />
              Erase
            </Button>
            <label className="ml-1 flex items-center gap-1.5 text-muted-foreground">
              <span>Brush</span>
              <input type="range" min={8} max={120} value={brushSize} disabled={disabled} onChange={(e) => setBrushSize(Number(e.target.value))} className="w-20 accent-violet-500" />
            </label>
            {hasMask && (
              <Button type="button" size="sm" variant="ghost" className="h-7 text-xs" disabled={disabled} onClick={clear}>
                Clear mask
              </Button>
            )}
          </div>
        ) : (
          toolbarWhenLocked
        )}
        {toolbarRight}
      </div>

      <div className="flex max-h-[340px] items-center justify-center overflow-hidden rounded-lg border border-border p-2" style={{ background: CHECKS }}>
        <div className="relative inline-block max-h-[320px] select-none">
          <img
            src={imageUrl}
            alt="Picture to edit"
            draggable={false}
            onLoad={(e) => {
              const el = e.currentTarget;
              if (paintable && el.naturalWidth && el.naturalHeight) {
                setImgDims({ w: el.naturalWidth, h: el.naturalHeight });
              }
            }}
            className="block max-h-[320px] max-w-full rounded object-contain"
          />
          {paintable && imgDims && (
            <canvas
              ref={canvasRef}
              width={imgDims.w}
              height={imgDims.h}
              aria-label="Edit mask canvas"
              onPointerDown={(e) => {
                if (disabled) return;
                e.currentTarget.setPointerCapture(e.pointerId);
                paintAt(e, true);
              }}
              onPointerMove={(e) => {
                if (!disabled && drawingRef.current.active) paintAt(e, false);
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

      {paintable && (
        <p className="text-[11px] text-muted-foreground">
          {hasMask ? "Masked edit active: only the shaded area will change" : "Paint over a region to edit only that area, or leave unmarked to edit the whole picture"}
        </p>
      )}
    </div>
  );
}
