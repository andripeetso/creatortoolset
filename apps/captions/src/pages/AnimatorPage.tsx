import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import {
  AlertCircle,
  ArrowLeft,
  Box,
  Check,
  Code2,
  Download,
  ExternalLink,
  Eye,
  Film,
  Layers,
  Loader2,
  Pencil,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Shapes,
  Square,
  ThumbsUp,
  Trash2,
  Type,
} from "lucide-react";
import {
  ANIMATION_PRESETS,
  ANIMATOR_FPS,
  ANIMATOR_MAX_SECONDS,
  ANIMATOR_MIN_SECONDS,
  ANIMATOR_NAME_MAX,
  ANIMATOR_NOTE_MAX,
  ANIMATOR_TEXT_MAX,
  type AnimationItem,
  type AnimationLayerSummary,
  type AnimationListView,
  type AnimationMode,
  type AnimationSummary,
  type EffectCraftStatus,
  type MacDrawState,
} from "@contracts/animator";
import type { AnimationStyle, AnimationStylesView } from "@contracts/editor-styles";
import { AppBar, ToolIntro } from "@/components/AppBar";
import { askRename } from "@/components/browse/browse";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import {
  ANIMATOR_STYLES_BASE,
  animationClipUrl,
  animationPreviewUrl,
  animationProjectUrl,
  animationStillUrl,
  buildAnimation,
  createAnimation,
  deleteAnimation,
  drawAnimation,
  getAnimation,
  likeAnimation,
  listAnimations,
  openAnimationInEditor,
  patchAnimation,
  previewAnimation,
  renderAnimation,
  STARTER_SCRIPT,
  stopAnimation,
  updateAnimation,
} from "@/lib/animator";
import { canChange, useMe } from "@/lib/auth";
import { currentWorkspace } from "@/lib/current-workspace";
import { confirmDialog } from "@/lib/dialogs";
import { listAnimationStyles } from "@/lib/editor";
import { timeAgo } from "@/lib/exports";
import { useCachedLoad } from "@/lib/local-cache";
import { onTopic } from "@/lib/sync";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace";
import { AnimationSheet, AnimationStyles, STYLE_WORDS, type OpenAnimation } from "./editor/AnimationStyles";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

const DARK_CHECKER_STYLE = {
  backgroundColor: "#14161e",
  backgroundImage:
    "linear-gradient(45deg, rgba(255,255,255,0.055) 25%, transparent 25%), linear-gradient(-45deg, rgba(255,255,255,0.055) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, rgba(255,255,255,0.055) 75%), linear-gradient(-45deg, transparent 75%, rgba(255,255,255,0.055) 75%)",
  backgroundSize: "24px 24px",
  backgroundPosition: "0 0, 0 12px, 12px -12px, -12px 0",
} as const;

const STATUS_LABEL: Record<AnimationSummary["status"], string> = {
  draft: "Draft",
  writing: "Writing script…",
  queued: "Waiting for Mac…",
  drawing: "Rendering…",
  done: "Ready",
  failed: "Failed",
};

const isBusy = (s: AnimationSummary["status"]) => s === "writing" || s === "queued" || s === "drawing";

function macNotice(mac: MacDrawState, macAlpha: MacDrawState, mode: AnimationMode): string | null {
  if (mode === "overlay") {
    if (macAlpha === "ok") return null;
    if (macAlpha === "needs_update") return "Update Creator Toolset on your Mac to draw transparent overlays.";
    return "Open Creator Toolset on your Mac to draw animations.";
  }
  return mac === "ok" ? null : "Open Creator Toolset on your Mac to draw animations.";
}

function LayerTypeIcon({ type }: { type: string }) {
  const t = type.toLowerCase();
  if (t.includes("text")) return <Type className="h-3.5 w-3.5 text-sky-400" />;
  if (t.includes("shape")) return <Shapes className="h-3.5 w-3.5 text-violet-400" />;
  if (t.includes("solid") || t.includes("null")) return <Box className="h-3.5 w-3.5 text-amber-400" />;
  return <Layers className="h-3.5 w-3.5 text-zinc-400" />;
}

export default function AnimatorPage() {
  const { id } = useParams();
  return id ? <AnimatorStudio key={id} id={id} /> : <AnimatorList />;
}

/* -------------------------------------------------------------------------- */
/* List view (/animator & /animator?tab=styles)                               */
/* -------------------------------------------------------------------------- */

function AnimatorList() {
  const navigate = useNavigate();
  const editable = canChange(useMe(), "animator");
  const [params, setParams] = useSearchParams();
  const tab = params.get("tab") === "styles" ? "styles" : "animations";
  const styles = useCachedLoad<AnimationStylesView>(ANIMATOR_STYLES_BASE, () => listAnimationStyles("animation", ANIMATOR_STYLES_BASE), { own: true });
  const [openStyle, setOpenStyle] = useState<OpenAnimation>(null);
  const [data, setData] = useState<AnimationListView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [openingId, setOpeningId] = useState<string | null>(null);

  const workspace = useWorkspace((s) => s.currentProjectId);
  const load = useCallback(() => {
    const asked = currentWorkspace();
    return listAnimations().then(
      (res) => {
        if (asked === currentWorkspace()) {
          setData(res);
          setError(null);
        }
      },
      (e) => setError(`Could not load animations: ${message(e)}`),
    );
  }, []);

  useEffect(() => {
    setData(null);
    void load();
  }, [workspace, load]);

  useEffect(() => onTopic("animator", () => void load()), [load]);

  const styleMap = useMemo(() => new Map((styles.data?.styles ?? []).map((s) => [s.id, s.name])), [styles.data]);
  const ec = data?.effectcraft;

  const startNew = async () => {
    if (!editable || creating) return;
    setCreating(true);
    setError(null);
    try {
      const useLayered = !!ec?.cli;
      const res = await createAnimation(
        useLayered
          ? {
              engine: "effectcraft",
              mode: "overlay",
              width: 1080,
              height: 1920,
              fps: 30,
              seconds: 3,
              build: true,
            }
          : {
              engine: "kit",
              mode: data?.macAlpha === "ok" ? "overlay" : "cutaway",
              width: 1080,
              height: 1920,
              fps: 30,
              seconds: 3,
            },
      );
      navigate(`/animator/${res.item.id}`);
    } catch (e) {
      setError(`Could not create animation: ${message(e)}`);
    } finally {
      setCreating(false);
    }
  };

  const quickOpenEditor = async (item: AnimationSummary) => {
    if (openingId) return;
    setOpeningId(item.id);
    setError(null);
    try {
      await openAnimationInEditor(item.id);
      await load();
    } catch (e) {
      setError(`Could not open desktop editor: ${message(e)}`);
    } finally {
      setOpeningId(null);
    }
  };

  const renameItem = async (item: AnimationSummary) => {
    const next = await askRename("Rename animation", item.name);
    if (!next || next === item.name) return;
    try {
      await updateAnimation(item.id, { name: next.slice(0, ANIMATOR_NAME_MAX) });
      await load();
    } catch (e) {
      setError(`Could not rename animation: ${message(e)}`);
    }
  };

  const removeItem = async (item: AnimationSummary) => {
    if (!(await confirmDialog({ title: `Delete “${item.name}”?`, ok: "Delete", danger: true }))) return;
    try {
      await deleteAnimation(item.id);
      await load();
    } catch (e) {
      setError(`Could not delete animation: ${message(e)}`);
    }
  };

  const items = data?.items ?? null;

  return (
    <div className="flex min-h-screen flex-col">
      <AppBar tool="Animator">
        {tab === "styles" ? (
          editable && !!styles.data?.styles.length && (
            <Button size="sm" onClick={() => setOpenStyle("new")}>
              <Plus className="h-4 w-4" />
              {STYLE_WORDS.animation.new}
            </Button>
          )
        ) : (
          editable && (
            <Button size="sm" disabled={creating} onClick={() => void startNew()}>
              {creating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
              New animation
            </Button>
          )
        )}
      </AppBar>

      <div className="mx-auto w-full max-w-6xl flex-1 px-4 pb-10 sm:px-6">
        <ToolIntro
          icon={Layers}
          title="Animator"
          line="Layered motion graphics and transparent overlays — editable by hand and AI"
        />
        <Tabs value={tab} onValueChange={(t) => setParams(t === "styles" ? { tab: t } : {})} className="mb-4">
          <TabsList>
            <TabsTrigger value="animations">Animations</TabsTrigger>
            <TabsTrigger value="styles">Animation styles</TabsTrigger>
          </TabsList>
        </Tabs>

        {error && (
          <div data-no-ask className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-400">
            <span>{error}</span>
            <Button size="sm" variant="outline" onClick={() => void load()}>
              Retry
            </Button>
          </div>
        )}

        {tab === "styles" ? (
          <>
            {styles.data && (
              <AnimationStyles
                kind="animation"
                base={ANIMATOR_STYLES_BASE}
                styles={styles.data.styles}
                open={openStyle}
                onOpen={setOpenStyle}
                onChanged={styles.refresh}
                editable={editable}
              />
            )}
            {!styles.data && styles.error && <p className="text-sm text-red-400">{styles.error}</p>}
          </>
        ) : items === null ? (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {[0, 1, 2].map((i) => (
              <div key={i} className="h-52 animate-pulse rounded-xl border border-zinc-500/15 bg-zinc-500/5" />
            ))}
          </div>
        ) : items.length === 0 ? (
          <div data-no-ask className="flex select-none flex-col items-center gap-3 rounded-2xl border border-dashed border-zinc-500/25 px-6 py-16 text-center">
            <Layers className="h-8 w-8 text-muted-foreground" />
            <div className="space-y-1">
              <p className="text-sm font-medium">No animations yet</p>
              <p className="max-w-md text-xs text-muted-foreground">
                Create an animation you can customize and render with transparent or solid backgrounds, or ask the assistant to build and refine one.
              </p>
            </div>
            {editable && (
              <Button size="sm" disabled={creating} onClick={() => void startNew()}>
                {creating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
                New animation
              </Button>
            )}
          </div>
        ) : (
          <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {items.map((item) => {
              const busy = isBusy(item.status);
              const styleName = item.styleId ? styleMap.get(item.styleId) : undefined;
              const isEc = item.engine === "effectcraft";
              return (
                <li
                  key={item.id}
                  className="group relative flex flex-col overflow-hidden rounded-xl border border-zinc-500/20 bg-card transition-colors hover:border-violet-500/60"
                >
                  <Link to={`/animator/${item.id}`} className="flex flex-1 flex-col">
                    <div
                      className="relative flex aspect-video w-full items-center justify-center overflow-hidden bg-zinc-950"
                      style={(item.clipMode ?? item.mode) === "overlay" ? DARK_CHECKER_STYLE : undefined}
                    >
                      {item.hasStill ? (
                        <img
                          src={animationStillUrl(item.id, "middle", item.rev)}
                          alt={item.name}
                          className="h-full w-full object-contain"
                        />
                      ) : item.hasPreview ? (
                        <img
                          src={animationPreviewUrl(item.id, item.rev)}
                          alt={item.name}
                          className="h-full w-full object-contain"
                        />
                      ) : (
                        <div className="flex flex-col items-center gap-1.5 px-4 text-center">
                          {busy ? (
                            <Loader2 className="h-6 w-6 animate-spin text-violet-400" />
                          ) : (
                            <Layers className="h-6 w-6 text-zinc-500" />
                          )}
                          {item.text && (
                            <span className="line-clamp-2 text-xs font-medium text-zinc-300">{item.text}</span>
                          )}
                        </div>
                      )}
                      <div className="absolute left-2 top-2 flex flex-wrap gap-1">
                        {isEc && item.layerCount !== undefined && (
                          <Badge variant="secondary" className="bg-violet-950/85 text-[10px] text-violet-200 backdrop-blur-sm">
                            {item.layerCount} {item.layerCount === 1 ? "layer" : "layers"}
                          </Badge>
                        )}
                        <Badge variant="secondary" className="bg-black/75 text-[10px] text-white backdrop-blur-sm">
                          {item.mode === "overlay" ? "Transparent WebM" : "Solid MP4"}
                        </Badge>
                        {item.watching && (
                          <Badge variant="secondary" className="gap-1 bg-emerald-950/90 text-[10px] text-emerald-300 backdrop-blur-sm">
                            <Radio className="h-2.5 w-2.5 animate-pulse" />
                            Live Link
                          </Badge>
                        )}
                        {item.status !== "done" && item.status !== "draft" && (
                          <Badge
                            variant={item.status === "failed" ? "destructive" : "secondary"}
                            className="text-[10px]"
                          >
                            {STATUS_LABEL[item.status]}
                          </Badge>
                        )}
                      </div>
                    </div>
                    <div className="flex flex-1 flex-col gap-1 p-3">
                      <span className="truncate pr-20 text-sm font-medium">{item.name}</span>
                      <span className="text-xs text-muted-foreground">
                        {item.width}×{item.height} · {item.seconds}s · {item.fps} fps
                        {styleName ? ` · ${styleName}` : ""}
                      </span>
                      <span className="mt-auto pt-1 text-[11px] text-muted-foreground/80">
                        Updated {timeAgo(item.updatedAt)}
                      </span>
                    </div>
                  </Link>
                  {editable && (
                    <div className="absolute bottom-2.5 right-2.5 flex items-center gap-1 opacity-90 sm:opacity-0 sm:transition-opacity sm:group-hover:opacity-100">
                      {isEc && ec?.app && (
                        <button
                          type="button"
                          title="Open in desktop editor"
                          aria-label={`Open ${item.name} in desktop editor`}
                          disabled={openingId === item.id}
                          onClick={() => void quickOpenEditor(item)}
                          className="rounded-md p-1.5 text-violet-400 hover:bg-violet-500/15 hover:text-violet-300"
                        >
                          {openingId === item.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ExternalLink className="h-3.5 w-3.5" />}
                        </button>
                      )}
                      <button
                        type="button"
                        aria-label={`Rename ${item.name}`}
                        onClick={() => void renameItem(item)}
                        className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        aria-label={`Delete ${item.name}`}
                        onClick={() => void removeItem(item)}
                        className="rounded-md p-1.5 text-muted-foreground hover:bg-red-500/15 hover:text-red-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Studio view (/animator/:id) — Layered Studio + Standard Animator view      */
/* -------------------------------------------------------------------------- */

function AnimatorStudio({ id }: { id: string }) {
  const navigate = useNavigate();
  const editable = canChange(useMe(), "animator");
  const styles = useCachedLoad<AnimationStylesView>(ANIMATOR_STYLES_BASE, () => listAnimationStyles("animation", ANIMATOR_STYLES_BASE), { own: true });
  const [newStyleOpen, setNewStyleOpen] = useState(false);

  const [item, setItem] = useState<AnimationItem | null>(null);
  const [mac, setMac] = useState<MacDrawState>("ok");
  const [macAlpha, setMacAlpha] = useState<MacDrawState>("ok");
  const [ec, setEc] = useState<EffectCraftStatus>({ cli: false, app: false });
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  // Local editable state
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  const [note, setNote] = useState("");
  const [styleId, setStyleId] = useState<string>("");
  const [width, setWidth] = useState(1080);
  const [height, setHeight] = useState(1920);
  const [fps, setFps] = useState(30);
  const [seconds, setSeconds] = useState(3);
  const [mode, setMode] = useState<AnimationMode>("overlay");
  const [script, setScript] = useState("");
  const [customScript, setCustomScript] = useState(false);
  const [showScript, setShowScript] = useState(false);

  // Quick inline text-layer edit state (EffectCraft)
  const [editingLayer, setEditingLayer] = useState<string | null>(null);
  const [layerTextDraft, setLayerTextDraft] = useState("");

  const [previewFrame, setPreviewFrame] = useState<"video" | "sheet" | "first" | "middle" | "last">("video");
  const [saving, setSaving] = useState(false);
  const [ecWorking, setEcWorking] = useState<"open" | "build" | "preview" | "render" | "patch" | null>(null);
  const [liking, setLiking] = useState(false);
  const [justLiked, setJustLiked] = useState(false);
  const dirtyRef = useRef(false);
  const scriptDirtyRef = useRef(false);
  const customScriptRef = useRef(false);
  customScriptRef.current = customScript;
  const initializedRef = useRef(false);

  const hydrate = useCallback((next: AnimationItem, forceForm: boolean) => {
    setItem(next);
    if (forceForm || !dirtyRef.current) {
      setName(next.name);
      setText(next.text);
      setNote(next.note);
      setStyleId(next.styleId ?? "");
      setWidth(next.width);
      setHeight(next.height);
      setFps(next.fps);
      setSeconds(next.seconds);
      setMode(next.mode);
      setScript(next.script);
      setCustomScript(next.customScript);
      if (!initializedRef.current && next.engine === "kit" && next.customScript) setShowScript(true);
      if (!initializedRef.current && next.engine === "effectcraft") {
        setPreviewFrame(next.hasClip ? "video" : next.hasPreview ? "sheet" : next.hasStill ? "middle" : "video");
      }
      initializedRef.current = true;
      dirtyRef.current = false;
      scriptDirtyRef.current = false;
    } else if (next.script && !customScriptRef.current && !scriptDirtyRef.current) {
      setScript(next.script);
    }
  }, []);

  const load = useCallback(
    (forceForm = false) =>
      getAnimation(id).then(
        (res) => {
          setMac(res.mac);
          setMacAlpha(res.macAlpha);
          if (res.effectcraft) setEc(res.effectcraft);
          setLoadError(null);
          hydrate(res.item, forceForm);
        },
        (e) => setLoadError(`Could not load animation: ${message(e)}`),
      ),
    [id, hydrate],
  );

  useEffect(() => {
    void load(true);
  }, [load]);

  useEffect(() => onTopic("animator", () => void load(false)), [load]);

  useEffect(() => {
    if (!item) return;
    if (item.hasClip) setPreviewFrame("video");
    else if (item.hasPreview) setPreviewFrame("sheet");
    else if (item.hasStill) setPreviewFrame("middle");
  }, [item?.rev, item?.hasClip, item?.hasPreview, item?.hasStill]);

  const markDirty = () => {
    dirtyRef.current = true;
  };

  const persistForm = async (overrides?: { customScript?: boolean; script?: string; styleId?: string | null; mode?: AnimationMode }) => {
    const cleanName = name.trim() || "Untitled animation";
    const nextCustom = overrides?.customScript ?? customScript;
    const sendScript = overrides?.script !== undefined || scriptDirtyRef.current;
    const nextStyle = overrides?.styleId !== undefined ? overrides.styleId : styleId || null;
    const nextMode = overrides?.mode ?? mode;
    const res = await updateAnimation(id, {
      name: cleanName,
      text,
      note,
      styleId: nextStyle,
      width,
      height,
      fps,
      seconds,
      mode: nextMode,
      customScript: nextCustom,
      ...(sendScript ? { script: overrides?.script ?? script } : {}),
    });
    dirtyRef.current = false;
    scriptDirtyRef.current = false;
    setMac(res.mac);
    setMacAlpha(res.macAlpha);
    if (res.effectcraft) setEc(res.effectcraft);
    hydrate(res.item, true);
    return res.item;
  };

  const handleSave = async () => {
    if (!editable || saving) return;
    setSaving(true);
    setActionError(null);
    try {
      await persistForm();
    } catch (e) {
      setActionError(`Could not save animation: ${message(e)}`);
    } finally {
      setSaving(false);
    }
  };

  /* ---- Layered animation actions ---- */

  const handleSwitchToStandard = async () => {
    if (!editable || saving) return;
    setSaving(true);
    setActionError(null);
    setStatusNotice(null);
    try {
      const res = await updateAnimation(id, { engine: "kit" });
      setMac(res.mac);
      setMacAlpha(res.macAlpha);
      if (res.effectcraft) setEc(res.effectcraft);
      hydrate(res.item, true);
    } catch (e) {
      setActionError(`Could not switch mode: ${message(e)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleOpenEditor = async () => {
    if (!editable || ecWorking) return;
    setEcWorking("open");
    setActionError(null);
    setStatusNotice(null);
    try {
      if (dirtyRef.current) await persistForm();
      const res = await openAnimationInEditor(id);
      if (res.effectcraft) setEc(res.effectcraft);
      hydrate(res.item, false);
      setStatusNotice(res.message);
    } catch (e) {
      setActionError(message(e));
    } finally {
      setEcWorking(null);
    }
  };

  const handleEcBuild = async (jsxOverride?: string) => {
    if (!editable || ecWorking) return;
    setEcWorking("build");
    setActionError(null);
    setStatusNotice(null);
    try {
      if (dirtyRef.current) await persistForm();
      const res = await buildAnimation(id, {
        ...(jsxOverride !== undefined ? { script: jsxOverride } : script.trim() ? { script } : {}),
        preview: true,
      });
      if (res.effectcraft) setEc(res.effectcraft);
      hydrate(res.item, true);
      setStatusNotice(`Built ${res.item.layers?.length ?? 0} layers in ${res.durationMs ?? 0}ms.`);
    } catch (e) {
      setActionError(message(e));
    } finally {
      setEcWorking(null);
    }
  };

  const handleEcPreview = async () => {
    if (ecWorking) return;
    setEcWorking("preview");
    setActionError(null);
    try {
      const res = await previewAnimation(id, { transparent: mode === "overlay" });
      if (res.effectcraft) setEc(res.effectcraft);
      hydrate(res.item, false);
      if (!res.item.hasClip && res.item.hasPreview) setPreviewFrame("sheet");
    } catch (e) {
      setActionError(message(e));
    } finally {
      setEcWorking(null);
    }
  };

  const handleEcRender = async () => {
    if (!editable || ecWorking) return;
    setEcWorking("render");
    setActionError(null);
    setStatusNotice(null);
    try {
      if (dirtyRef.current) await persistForm();
      const res = await renderAnimation(id, { mode });
      if (res.effectcraft) setEc(res.effectcraft);
      hydrate(res.item, false);
      setPreviewFrame("video");
      const kb = res.bytes ? Math.round(res.bytes / 1024) : 0;
      const secs = res.durationMs ? (res.durationMs / 1000).toFixed(1) : "?";
      setStatusNotice(`Rendered ${mode === "overlay" ? "transparent WebM" : "H.264 MP4"} (${kb} KB) in ${secs}s.`);
    } catch (e) {
      setActionError(message(e));
    } finally {
      setEcWorking(null);
    }
  };

  const handleQuickPatchText = async (layer: AnimationLayerSummary) => {
    if (!editable || ecWorking || !layerTextDraft.trim()) return;
    setEcWorking("patch");
    setActionError(null);
    try {
      const res = await patchAnimation(id, {
        edits: [{ layer: `#${layer.index}`, prop: "text/sourceText", value: layerTextDraft }],
        preview: true,
      });
      hydrate(res.item, false);
      setEditingLayer(null);
      setLayerTextDraft("");
      setStatusNotice(`Updated layer "${layer.name}".`);
    } catch (e) {
      setActionError(message(e));
    } finally {
      setEcWorking(null);
    }
  };

  /* ---- Standard animation actions ---- */

  const handleDraw = async (drawMode: "ai" | "script", fix = false) => {
    if (!editable || saving) return;
    setSaving(true);
    setActionError(null);
    try {
      const targetScript = drawMode === "script" && !script.trim() ? STARTER_SCRIPT : script;
      if (drawMode === "script" && !script.trim()) setScript(STARTER_SCRIPT);
      await persistForm({
        customScript: drawMode === "script",
        ...(drawMode === "script" ? { script: targetScript } : {}),
      });
      const res = await drawAnimation(id, {
        mode: drawMode,
        ...(drawMode === "script" ? { script: targetScript } : {}),
        ...(fix ? { fix: true } : {}),
      });
      setMac(res.mac);
      setMacAlpha(res.macAlpha);
      hydrate(res.item, false);
    } catch (e) {
      setActionError(`Could not create animation: ${message(e)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleStop = async () => {
    if (!editable) return;
    setActionError(null);
    try {
      const res = await stopAnimation(id);
      setMac(res.mac);
      setMacAlpha(res.macAlpha);
      hydrate(res.item, false);
    } catch (e) {
      setActionError(`Could not stop animation: ${message(e)}`);
    }
  };

  const handleLike = async () => {
    if (!editable || liking || !item?.hasStill) return;
    if (!styleId) {
      setActionError("Pick an animation style first to save this still to it.");
      return;
    }
    setLiking(true);
    setActionError(null);
    try {
      const res = await likeAnimation(id, styleId);
      hydrate(res.item, false);
      setJustLiked(true);
      void styles.refresh();
      setTimeout(() => setJustLiked(false), 2500);
    } catch (e) {
      setActionError(`Could not save liked still: ${message(e)}`);
    } finally {
      setLiking(false);
    }
  };

  const handleDelete = async () => {
    if (!editable || !item) return;
    if (!(await confirmDialog({ title: `Delete “${item.name}”?`, ok: "Delete", danger: true }))) return;
    try {
      await deleteAnimation(id);
      navigate("/animator", { replace: true });
    } catch (e) {
      setActionError(`Could not delete animation: ${message(e)}`);
    }
  };

  if (loadError) {
    return (
      <div className="flex min-h-screen flex-col">
        <AppBar tool="Animator" />
        <div data-no-ask className="mx-auto flex max-w-md flex-1 flex-col items-center justify-center gap-3 px-4 text-center">
          <p className="text-sm text-red-400">{loadError}</p>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" onClick={() => navigate("/animator")}>
              Back to Animator
            </Button>
            <Button size="sm" onClick={() => void load(true)}>
              Retry
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (!item) {
    return (
      <div className="flex min-h-screen flex-col">
        <AppBar tool="Animator" />
        <div className="flex flex-1 items-center justify-center">
          <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
        </div>
      </div>
    );
  }

  const isEc = item.engine === "effectcraft";
  const busy = isBusy(item.status) || ecWorking !== null;
  const clipMode = item.clipMode ?? item.mode;
  const ext = clipMode === "overlay" ? "webm" : "mp4";

  /* ========================================================================== */
  /* Layered Studio                                                             */
  /* ========================================================================== */
  if (isEc) {
    const layers = item.layers ?? [];
    return (
      <div className="flex min-h-screen flex-col">
        <AppBar tool="Animator">
          <Button size="sm" variant="ghost" onClick={() => navigate("/animator")}>
            <ArrowLeft className="h-4 w-4" />
            All animations
          </Button>
          {item.watching && (
            <Badge variant="secondary" className="hidden gap-1.5 border border-emerald-500/30 bg-emerald-500/10 text-emerald-300 sm:inline-flex">
              <Radio className="h-3 w-3 animate-pulse" />
              Live Link
            </Badge>
          )}
          {item.hasClip && (
            <Button size="sm" variant="outline" asChild>
              <a href={animationClipUrl(item.id, item.rev, true)} download>
                <Download className="h-4 w-4" />
                .{ext}
              </a>
            </Button>
          )}
          {item.hasProject && (
            <Button size="sm" variant="outline" asChild>
              <a href={animationProjectUrl(item.id)} download>
                <Download className="h-4 w-4" />
                Project
              </a>
            </Button>
          )}
          {editable && (
            <>
              <Button
                size="sm"
                variant="outline"
                disabled={busy || !ec.cli || !item.hasProject}
                onClick={() => void handleEcRender()}
              >
                {ecWorking === "render" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
                {mode === "overlay" ? "Render WebM" : "Render MP4"}
              </Button>
              {ec.app && (
                <Button
                  size="sm"
                  disabled={ecWorking === "open"}
                  onClick={() => void handleOpenEditor()}
                >
                  {ecWorking === "open" ? <Loader2 className="h-4 w-4 animate-spin" /> : <ExternalLink className="h-4 w-4" />}
                  Open in desktop editor
                </Button>
              )}
            </>
          )}
        </AppBar>

        <div className="mx-auto grid w-full max-w-6xl flex-1 grid-cols-1 gap-6 px-4 py-6 sm:px-6 lg:grid-cols-[minmax(0,1fr)_380px]">
          {/* Left: Dark studio preview stage + frame strip */}
          <section className="flex flex-col gap-4">
            {!ec.cli && (
              <div data-no-ask className="flex select-none flex-wrap items-center justify-between gap-2.5 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-sm text-amber-200">
                <span className="flex items-center gap-2.5">
                  <AlertCircle className="h-4 w-4 shrink-0 text-amber-400" />
                  <span>Layered rendering requires a connected Mac running Creator Toolset.</span>
                </span>
                {editable && (
                  <Button size="sm" variant="outline" disabled={saving} onClick={() => void handleSwitchToStandard()}>
                    Switch to standard Animator
                  </Button>
                )}
              </div>
            )}

            {item.watching && (
              <div data-no-ask className="flex select-none items-center gap-2.5 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2 text-xs text-emerald-200">
                <Radio className="h-3.5 w-3.5 shrink-0 animate-pulse text-emerald-400" />
                <span>
                  Live Link active — edit layers, keyframes, and effects in the desktop editor and press <strong>⌘S</strong> to auto-sync here.
                </span>
              </div>
            )}

            {statusNotice && !actionError && (
              <div data-no-ask className="flex items-center justify-between gap-3 rounded-xl border border-violet-500/25 bg-violet-500/10 px-3.5 py-2 text-xs text-violet-200">
                <span>{statusNotice}</span>
                <button type="button" onClick={() => setStatusNotice(null)} className="text-violet-300 hover:underline">
                  Dismiss
                </button>
              </div>
            )}

            {(actionError || (item.status === "failed" && item.error)) && (
              <div data-no-ask className="flex items-center justify-between gap-3 rounded-xl border border-red-500/30 bg-red-500/10 px-3.5 py-2.5 text-sm text-red-300">
                <span className="min-w-0 flex-1">{actionError ?? item.error}</span>
                {actionError && (
                  <Button size="sm" variant="ghost" onClick={() => setActionError(null)}>
                    Dismiss
                  </Button>
                )}
              </div>
            )}

            <div className="relative flex min-h-[380px] flex-1 items-center justify-center overflow-hidden rounded-2xl border border-zinc-500/20 bg-zinc-950/80 p-4">
              {previewFrame === "sheet" && item.hasPreview ? (
                <div className="relative flex max-h-[min(64vh,600px)] w-full items-center justify-center overflow-hidden rounded-xl border border-white/10 bg-[#14161e] p-2 shadow-2xl">
                  <img
                    src={animationPreviewUrl(item.id, item.rev)}
                    alt={`${item.name} preview frames`}
                    className="max-h-[min(60vh,560px)] w-full object-contain"
                  />
                </div>
              ) : (
                <div
                  className="relative flex max-h-[min(64vh,600px)] max-w-full items-center justify-center overflow-hidden rounded-xl border border-white/10 shadow-2xl"
                  style={{
                    aspectRatio: `${width} / ${height}`,
                    height: height >= width ? "min(60vh, 560px)" : undefined,
                    width: width > height ? "100%" : undefined,
                    ...((previewFrame === "video" && item.hasClip ? clipMode : mode) === "overlay"
                      ? DARK_CHECKER_STYLE
                      : { backgroundColor: "#000" }),
                  }}
                >
                  {previewFrame === "video" && item.hasClip ? (
                    <video
                      key={`${item.id}:${item.rev}:${clipMode}`}
                      src={animationClipUrl(item.id, item.rev)}
                      controls
                      autoPlay
                      loop
                      muted
                      playsInline
                      className="h-full w-full object-contain"
                    />
                  ) : (previewFrame === "first" || previewFrame === "middle" || previewFrame === "last") && item.hasStill ? (
                    <img
                      src={animationStillUrl(item.id, previewFrame, item.rev)}
                      alt={`${item.name} — ${previewFrame} frame`}
                      className="h-full w-full object-contain"
                    />
                  ) : item.hasStill ? (
                    <img
                      src={animationStillUrl(item.id, "middle", item.rev)}
                      alt={`${item.name} preview`}
                      className="h-full w-full object-contain"
                    />
                  ) : (
                    <div data-no-ask className="flex h-full w-full select-none flex-col items-center justify-center gap-3 p-6 text-center">
                      <Layers className="h-8 w-8 text-violet-400/80" />
                      <p className="text-sm font-medium text-white">No layers built yet</p>
                      <p className="max-w-xs text-xs text-zinc-400">
                        {ec.cli
                          ? "Build a starter composition, open the desktop editor, or ask the assistant to design this animation."
                          : "Connect a Mac running Creator Toolset to render layered animations, or switch to standard Animator."}
                      </p>
                      {editable && ec.cli && (
                        <Button size="sm" onClick={() => void handleEcBuild()}>
                          Build starter layers
                        </Button>
                      )}
                      {editable && !ec.cli && (
                        <Button size="sm" variant="outline" disabled={saving} onClick={() => void handleSwitchToStandard()}>
                          Switch to standard Animator
                        </Button>
                      )}
                    </div>
                  )}

                  {busy && (
                    <div data-no-ask className="absolute inset-0 flex select-none flex-col items-center justify-center gap-2 bg-black/65 backdrop-blur-[2px]">
                      <Loader2 className="h-7 w-7 animate-spin text-violet-400" />
                      <span className="text-sm font-medium text-white">
                        {ecWorking === "render"
                          ? "Rendering…"
                          : ecWorking === "build"
                            ? "Building composition…"
                            : ecWorking === "patch"
                              ? "Updating layer…"
                              : STATUS_LABEL[item.status]}
                      </span>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Frame & clip switcher */}
            <div className="flex flex-wrap items-center gap-2">
              {item.hasClip && (
                <button
                  type="button"
                  onClick={() => setPreviewFrame("video")}
                  className={cn(
                    "flex h-14 w-20 flex-col items-center justify-center gap-1 rounded-lg border text-xs font-medium transition-colors",
                    previewFrame === "video"
                      ? "border-violet-500 bg-violet-500/15 text-foreground"
                      : "border-zinc-500/20 bg-card text-muted-foreground hover:border-zinc-500/40",
                  )}
                >
                  <Play className="h-3.5 w-3.5" />
                  Video
                </button>
              )}
              {item.hasPreview && (
                <button
                  type="button"
                  onClick={() => setPreviewFrame("sheet")}
                  className={cn(
                    "flex h-14 w-24 flex-col items-center justify-center gap-1 rounded-lg border text-xs font-medium transition-colors",
                    previewFrame === "sheet"
                      ? "border-violet-500 bg-violet-500/15 text-foreground"
                      : "border-zinc-500/20 bg-card text-muted-foreground hover:border-zinc-500/40",
                  )}
                >
                  <Eye className="h-3.5 w-3.5" />
                  Filmstrip
                </button>
              )}
              {item.hasStill &&
                (["first", "middle", "last"] as const).map((which) => (
                  <button
                    key={which}
                    type="button"
                    onClick={() => setPreviewFrame(which)}
                    className={cn(
                      "relative h-14 w-20 overflow-hidden rounded-lg border transition-colors",
                      previewFrame === which ? "border-violet-500 ring-1 ring-violet-500" : "border-zinc-500/20 hover:border-zinc-500/50",
                    )}
                    style={mode === "overlay" ? DARK_CHECKER_STYLE : { backgroundColor: "#000" }}
                  >
                    <img
                      src={animationStillUrl(item.id, which, item.rev)}
                      alt={`${which} frame`}
                      className="h-full w-full object-contain"
                    />
                    <span className="absolute bottom-0.5 right-1 rounded bg-black/75 px-1 text-[10px] capitalize text-white">
                      {which}
                    </span>
                  </button>
                ))}
              {item.hasProject && ec.cli && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="ml-auto"
                  disabled={busy}
                  onClick={() => void handleEcPreview()}
                >
                  <RefreshCw className={cn("h-3.5 w-3.5", ecWorking === "preview" && "animate-spin")} />
                  Refresh preview
                </Button>
              )}
            </div>
          </section>

          {/* Right: Layered Inspector + Export Settings + Advanced Script */}
          <aside className="flex flex-col gap-4 rounded-2xl border border-zinc-500/20 bg-card p-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="anim-name">Name</Label>
              <Input
                id="anim-name"
                disabled={!editable}
                value={name}
                maxLength={ANIMATOR_NAME_MAX}
                onChange={(e) => {
                  setName(e.target.value);
                  markDirty();
                }}
                onBlur={() => dirtyRef.current && editable && void handleSave()}
              />
              <span className="text-[11px] text-muted-foreground">
                {item.compName ?? "Comp 1"} · {item.width}×{item.height} · {item.seconds}s · {item.fps} fps
              </span>
            </div>

            {/* Layers tree */}
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <Label className="flex items-center gap-1.5">
                  <Layers className="h-3.5 w-3.5 text-violet-400" />
                  Layers ({layers.length})
                </Label>
                {editable && ec.app && (
                  <button
                    type="button"
                    onClick={() => void handleOpenEditor()}
                    className="text-xs text-violet-400 hover:underline"
                  >
                    Edit visually →
                  </button>
                )}
              </div>

              {layers.length === 0 ? (
                <div data-no-ask className="select-none rounded-xl border border-dashed border-zinc-500/20 px-3 py-4 text-center text-xs text-muted-foreground">
                  {ec.cli
                    ? "No layers yet. Build starter layers or ask the assistant to design this animation."
                    : "No layers yet. Switch to standard Animator or connect your Mac."}
                </div>
              ) : (
                <ul className="flex max-h-64 flex-col gap-1.5 overflow-y-auto pr-0.5">
                  {layers.map((layer) => {
                    const isText = layer.type.toLowerCase().includes("text");
                    const isEditing = editingLayer === `#${layer.index}`;
                    return (
                      <li
                        key={`${layer.id}-${layer.index}`}
                        className="flex flex-col gap-1.5 rounded-lg border border-zinc-500/15 bg-background/60 px-2.5 py-2"
                      >
                        <div className="flex items-center gap-2">
                          <span className="w-5 shrink-0 font-mono text-[10px] text-muted-foreground">#{layer.index}</span>
                          <LayerTypeIcon type={layer.type} />
                          <span className="min-w-0 flex-1 truncate text-xs font-medium">{layer.name}</span>
                          {layer.threeD && (
                            <Badge variant="secondary" className="h-4 px-1 text-[9px]">
                              3D
                            </Badge>
                          )}
                          <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                            {layer.in.toFixed(1)}–{layer.out.toFixed(1)}s
                          </span>
                          {editable && isText && ec.cli && (
                            <button
                              type="button"
                              title="Quick-edit text"
                              onClick={() => {
                                setEditingLayer(isEditing ? null : `#${layer.index}`);
                                setLayerTextDraft("");
                              }}
                              className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                            >
                              <Pencil className="h-3 w-3" />
                            </button>
                          )}
                        </div>
                        {isEditing && (
                          <div className="flex items-center gap-1.5 pt-1">
                            <Input
                              value={layerTextDraft}
                              onChange={(e) => setLayerTextDraft(e.target.value)}
                              placeholder={`New text for ${layer.name}…`}
                              className="h-7 text-xs"
                              onKeyDown={(e) => {
                                if (e.key === "Enter") void handleQuickPatchText(layer);
                              }}
                            />
                            <Button
                              size="sm"
                              className="h-7 px-2 text-xs"
                              disabled={busy || !layerTextDraft.trim()}
                              onClick={() => void handleQuickPatchText(layer)}
                            >
                              Apply
                            </Button>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            {/* Output format */}
            <div className="flex flex-col gap-1.5 border-t border-zinc-500/15 pt-3">
              <Label>Export format</Label>
              <div className="grid grid-cols-2 gap-1.5">
                {(
                  [
                    ["overlay", "Transparent (WebM)"],
                    ["cutaway", "Solid (MP4)"],
                  ] as const
                ).map(([m, label]) => (
                  <button
                    key={m}
                    type="button"
                    disabled={!editable}
                    onClick={() => {
                      setMode(m);
                      void persistForm({ mode: m });
                    }}
                    className={cn(
                      "rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors",
                      mode === m
                        ? "border-violet-500 bg-violet-500/15 text-foreground"
                        : "border-zinc-500/20 text-muted-foreground hover:border-zinc-500/40",
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {/* Collapsible advanced script */}
            <div className="border-t border-zinc-500/15 pt-3">
              <button
                type="button"
                onClick={() => setShowScript((v) => !v)}
                className="flex w-full items-center justify-between text-xs font-medium text-muted-foreground hover:text-foreground"
              >
                <span className="flex items-center gap-1.5">
                  <Code2 className="h-3.5 w-3.5" />
                  Advanced script
                </span>
                <span>{showScript ? "Hide" : "View / edit"}</span>
              </button>

              {showScript && (
                <div className="mt-2.5 flex flex-col gap-2">
                  <Textarea
                    disabled={!editable}
                    rows={10}
                    spellCheck={false}
                    value={script}
                    placeholder="// Animation composition script"
                    onChange={(e) => {
                      setScript(e.target.value);
                      scriptDirtyRef.current = true;
                      markDirty();
                    }}
                    className="font-mono text-[11px] leading-relaxed"
                  />
                  {editable && ec.cli && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void handleEcBuild(script)}
                    >
                      {ecWorking === "build" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                      Rebuild from script
                    </Button>
                  )}
                </div>
              )}
            </div>

            {editable && (
              <div className="mt-auto flex items-center justify-between border-t border-zinc-500/15 pt-3">
                <Button size="sm" variant="ghost" className="text-red-400 hover:bg-red-500/10 hover:text-red-300" onClick={() => void handleDelete()}>
                  <Trash2 className="h-3.5 w-3.5" />
                  Delete
                </Button>
                {dirtyRef.current && (
                  <Button size="sm" variant="outline" disabled={saving} onClick={() => void handleSave()}>
                    Save name
                  </Button>
                )}
              </div>
            )}
          </aside>
        </div>
      </div>
    );
  }

  /* ========================================================================== */
  /* Standard Animator Studio                                                   */
  /* ========================================================================== */

  const macWarning = macNotice(mac, macAlpha, mode);
  const activePreset = ANIMATION_PRESETS.find((p) => p.width === width && p.height === height)?.id ?? "custom";

  return (
    <div className="flex min-h-screen flex-col">
      <AppBar tool="Animator">
        <Button size="sm" variant="ghost" onClick={() => navigate("/animator")}>
          <ArrowLeft className="h-4 w-4" />
          All animations
        </Button>
        {item.hasClip && (
          <Button size="sm" variant="outline" asChild>
            <a href={animationClipUrl(item.id, item.rev, true)} download>
              <Download className="h-4 w-4" />
              Download .{ext}
            </a>
          </Button>
        )}
        {editable && item.hasStill && (
          <Button size="sm" variant="outline" disabled={liking || !styleId} onClick={() => void handleLike()}>
            {justLiked ? <Check className="h-4 w-4 text-emerald-400" /> : <ThumbsUp className="h-4 w-4" />}
            {justLiked ? "Saved to style" : "Like still"}
          </Button>
        )}
        {editable &&
          (busy ? (
            <Button size="sm" variant="destructive" onClick={() => void handleStop()}>
              <Square className="h-3.5 w-3.5" />
              Stop
            </Button>
          ) : (
            <Button
              size="sm"
              disabled={saving || !!macWarning}
              onClick={() => void handleDraw(customScript ? "script" : "ai")}
            >
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : item.hasClip ? <RefreshCw className="h-4 w-4" /> : <Play className="h-4 w-4" />}
              {item.hasClip ? "Update animation" : "Create animation"}
            </Button>
          ))}
      </AppBar>

      <div className="mx-auto grid w-full max-w-6xl flex-1 grid-cols-1 gap-6 px-4 py-6 sm:px-6 lg:grid-cols-[minmax(0,1fr)_380px]">
        <section className="flex flex-col gap-4">
          {macWarning && (
            <div data-no-ask className="flex select-none items-center gap-2.5 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-sm text-amber-200">
              <AlertCircle className="h-4 w-4 shrink-0 text-amber-400" />
              <span>{macWarning}</span>
            </div>
          )}

          {actionError && (
            <div data-no-ask className="flex items-center justify-between gap-3 rounded-xl border border-red-500/30 bg-red-500/10 px-3.5 py-2.5 text-sm text-red-400">
              <span>{actionError}</span>
              <Button size="sm" variant="ghost" onClick={() => setActionError(null)}>
                Dismiss
              </Button>
            </div>
          )}

          {item.status === "failed" && item.error && (
            <div data-no-ask className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-500/30 bg-red-500/10 px-3.5 py-2.5 text-sm text-red-300">
              <span className="min-w-0 flex-1">{item.error}</span>
              {editable && (
                <div className="flex items-center gap-2">
                  {!customScript && script.trim() && (
                    <Button size="sm" variant="outline" disabled={saving || !!macWarning} onClick={() => void handleDraw("ai", true)}>
                      Fix script
                    </Button>
                  )}
                  <Button size="sm" variant="outline" disabled={saving || !!macWarning} onClick={() => void handleDraw(customScript ? "script" : "ai")}>
                    Retry
                  </Button>
                </div>
              )}
            </div>
          )}

          <div className="relative flex min-h-[360px] flex-1 items-center justify-center overflow-hidden rounded-2xl border border-zinc-500/20 bg-zinc-950/70 p-4">
            <div
              className="relative flex max-h-[min(64vh,600px)] max-w-full items-center justify-center overflow-hidden rounded-xl border border-white/10 shadow-2xl"
              style={{
                aspectRatio: `${width} / ${height}`,
                height: height >= width ? "min(60vh, 560px)" : undefined,
                width: width > height ? "100%" : undefined,
                ...(((previewFrame === "video" && item.hasClip) || (previewFrame !== "video" && item.hasStill) ? clipMode : mode) === "overlay"
                  ? DARK_CHECKER_STYLE
                  : { backgroundColor: "#000" }),
              }}
            >
              {previewFrame === "video" && item.hasClip ? (
                <video
                  key={`${item.id}:${item.rev}:${clipMode}`}
                  src={animationClipUrl(item.id, item.rev)}
                  controls
                  autoPlay
                  loop
                  muted
                  playsInline
                  className="h-full w-full object-contain"
                />
              ) : (previewFrame === "first" || previewFrame === "middle" || previewFrame === "last") && item.hasStill ? (
                <img
                  src={animationStillUrl(item.id, previewFrame, item.rev)}
                  alt={`${item.name} — ${previewFrame} frame`}
                  className="h-full w-full object-contain"
                />
              ) : (
                <div data-no-ask className="flex h-full w-full select-none flex-col items-center justify-center gap-3 p-6 text-center">
                  <Film className="h-6 w-6 text-zinc-500" />
                  <p className="max-w-[85%] text-xl font-bold tracking-tight text-white sm:text-2xl">
                    {text.trim() || "Untitled animation"}
                  </p>
                  <p className="text-xs text-zinc-400">
                    {width}×{height} · {seconds}s · {fps} fps · {mode === "overlay" ? "Transparent overlay" : "Solid card"}
                  </p>
                </div>
              )}

              {busy && (
                <div data-no-ask className="absolute inset-0 flex select-none flex-col items-center justify-center gap-2 bg-black/60 backdrop-blur-[2px]">
                  <Loader2 className="h-7 w-7 animate-spin text-violet-400" />
                  <span className="text-sm font-medium text-white">{STATUS_LABEL[item.status]}</span>
                </div>
              )}
            </div>
          </div>

          {item.hasStill && (
            <div className="flex flex-wrap items-center gap-2.5">
              {item.hasClip && (
                <button
                  type="button"
                  onClick={() => setPreviewFrame("video")}
                  className={cn(
                    "flex h-16 w-20 flex-col items-center justify-center gap-1 rounded-lg border text-xs font-medium transition-colors",
                    previewFrame === "video"
                      ? "border-violet-500 bg-violet-500/15 text-foreground"
                      : "border-zinc-500/20 bg-card text-muted-foreground hover:border-zinc-500/40",
                  )}
                >
                  <Play className="h-4 w-4" />
                  Clip
                </button>
              )}
              {(["first", "middle", "last"] as const).map((which) => (
                <button
                  key={which}
                  type="button"
                  onClick={() => setPreviewFrame(which)}
                  className={cn(
                    "relative h-16 w-24 overflow-hidden rounded-lg border bg-zinc-950 transition-colors",
                    previewFrame === which ? "border-violet-500 ring-1 ring-violet-500" : "border-zinc-500/20 hover:border-zinc-500/50",
                  )}
                  style={clipMode === "overlay" ? DARK_CHECKER_STYLE : undefined}
                >
                  <img
                    src={animationStillUrl(item.id, which, item.rev)}
                    alt={`${which} frame`}
                    className="h-full w-full object-contain"
                  />
                  <span className="absolute bottom-0.5 right-1 rounded bg-black/75 px-1 text-[10px] capitalize text-white">
                    {which}
                  </span>
                </button>
              ))}
            </div>
          )}
        </section>

        <aside className="flex flex-col gap-4 rounded-2xl border border-zinc-500/20 bg-card p-4">
          {editable && ec.cli && (
            <div className="flex items-center justify-end">
              <button
                type="button"
                onClick={() => void handleEcBuild("")}
                className="text-xs text-violet-400 hover:underline"
              >
                Switch to layered mode
              </button>
            </div>
          )}

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="anim-name">Name</Label>
            <Input
              id="anim-name"
              disabled={!editable}
              value={name}
              maxLength={ANIMATOR_NAME_MAX}
              onChange={(e) => {
                setName(e.target.value);
                markDirty();
              }}
              onBlur={() => dirtyRef.current && editable && void handleSave()}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="anim-text">Words on screen</Label>
            <Textarea
              id="anim-text"
              disabled={!editable}
              rows={2}
              maxLength={ANIMATOR_TEXT_MAX}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                markDirty();
              }}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="anim-note">Motion &amp; look direction</Label>
            <Textarea
              id="anim-note"
              disabled={!editable}
              rows={3}
              maxLength={ANIMATOR_NOTE_MAX}
              value={note}
              onChange={(e) => {
                setNote(e.target.value);
                markDirty();
              }}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <Label htmlFor="anim-style">Animation style</Label>
              {editable && (
                <button type="button" onClick={() => setNewStyleOpen(true)} className="text-xs text-violet-400 hover:underline">
                  + New style
                </button>
              )}
            </div>
            <select
              id="anim-style"
              disabled={!editable}
              value={styleId}
              onChange={(e) => {
                setStyleId(e.target.value);
                markDirty();
              }}
              className="rounded-md border border-input bg-background px-2.5 py-2 text-sm"
            >
              <option value="">None (use direction above)</option>
              {(styles.data?.styles ?? []).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>

          <div className="flex flex-col gap-1.5">
            <Label>Frame size</Label>
            <div className="grid grid-cols-3 gap-1.5">
              {ANIMATION_PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  disabled={!editable}
                  onClick={() => {
                    setWidth(p.width);
                    setHeight(p.height);
                    markDirty();
                  }}
                  className={cn(
                    "rounded-lg border px-2 py-1.5 text-xs font-medium transition-colors",
                    activePreset === p.id
                      ? "border-violet-500 bg-violet-500/15 text-foreground"
                      : "border-zinc-500/20 text-muted-foreground hover:border-zinc-500/40",
                  )}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <Label>Background</Label>
            <div className="grid grid-cols-2 gap-1.5">
              {(
                [
                  ["cutaway", "Solid (MP4)"],
                  ["overlay", "Transparent (WebM)"],
                ] as const
              ).map(([m, label]) => (
                <button
                  key={m}
                  type="button"
                  disabled={!editable}
                  onClick={() => {
                    setMode(m);
                    markDirty();
                  }}
                  className={cn(
                    "rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors",
                    mode === m
                      ? "border-violet-500 bg-violet-500/15 text-foreground"
                      : "border-zinc-500/20 text-muted-foreground hover:border-zinc-500/40",
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="anim-seconds">Duration (seconds)</Label>
              <Input
                id="anim-seconds"
                type="number"
                disabled={!editable}
                min={ANIMATOR_MIN_SECONDS}
                max={ANIMATOR_MAX_SECONDS}
                step={0.1}
                value={seconds}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (Number.isFinite(v)) {
                    setSeconds(v);
                    markDirty();
                  }
                }}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="anim-fps">Frame rate</Label>
              <select
                id="anim-fps"
                disabled={!editable}
                value={fps}
                onChange={(e) => {
                  setFps(Number(e.target.value));
                  markDirty();
                }}
                className="rounded-md border border-input bg-background px-2.5 py-2 text-sm"
              >
                {ANIMATOR_FPS.map((f) => (
                  <option key={f} value={f}>
                    {f} fps
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="border-t border-zinc-500/15 pt-3">
            <button
              type="button"
              onClick={() => setShowScript((v) => !v)}
              className="flex w-full items-center justify-between text-xs font-medium text-muted-foreground hover:text-foreground"
            >
              <span className="flex items-center gap-1.5">
                <Code2 className="h-3.5 w-3.5" />
                Advanced script
              </span>
              <span>{showScript ? "Hide" : script.trim() ? "View / edit" : "Write custom"}</span>
            </button>

            {showScript && (
              <div className="mt-2.5 flex flex-col gap-2">
                <Textarea
                  disabled={!editable}
                  rows={8}
                  spellCheck={false}
                  value={script}
                  onChange={(e) => {
                    setScript(e.target.value);
                    setCustomScript(true);
                    scriptDirtyRef.current = true;
                    markDirty();
                  }}
                  className="font-mono text-xs leading-relaxed"
                />
                {editable && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={saving || busy || !!macWarning || !script.trim()}
                    onClick={() => void handleDraw("script")}
                  >
                    Draw this script
                  </Button>
                )}
              </div>
            )}
          </div>

          {editable && (
            <div className="mt-auto flex items-center justify-between border-t border-zinc-500/15 pt-3">
              <Button size="sm" variant="ghost" className="text-red-400 hover:bg-red-500/10 hover:text-red-300" onClick={() => void handleDelete()}>
                <Trash2 className="h-3.5 w-3.5" />
                Delete
              </Button>
              <Button size="sm" variant="outline" disabled={saving || !dirtyRef.current} onClick={() => void handleSave()}>
                Save changes
              </Button>
            </div>
          )}
        </aside>
      </div>

      {newStyleOpen && (
        <AnimationSheet
          kind="animation"
          base={ANIMATOR_STYLES_BASE}
          style={null}
          onClose={() => setNewStyleOpen(false)}
          onSaved={async (saved: AnimationStyle) => {
            await styles.refresh();
            setStyleId(saved.id);
            markDirty();
          }}
        />
      )}
    </div>
  );
}
