import { useRef, type ReactNode } from "react";
import { Monitor, Moon, Sun, type LucideIcon } from "lucide-react";
import { useShareTheme, type ThemeChoice } from "@/components/ShareTheme";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import { BROWSE_TOOLS, BROWSE_VIEWS, persistDefaultView, resetDefaultViews, useDefaultViews, type BrowseTool } from "@/components/browse/views";
import { canUse, canUseTile, useMe } from "@/lib/auth";
import { canRecordScreen } from "@/lib/mac-record";
import { persistChatBubble, persistChatWave, persistHomeGlow, persistOwnColour, persistProjectTint, useAppearance } from "@/lib/settings";
import { cn } from "@/lib/utils";
import { isHexColour, PROJECT_COLORS, projectColor, useWorkspace, type ProjectColor } from "@/lib/workspace";
import { persistClipView, useClipView, type ClipView } from "@/pages/library/clip";
import { Card, markSave, Row, Section, SettingsSelect } from "./ui";

const OPTIONS: Array<{ id: ThemeChoice; label: string; icon: LucideIcon }> = [
  { id: "system", label: "System", icon: Monitor },
  { id: "light", label: "Light", icon: Sun },
  { id: "dark", label: "Dark", icon: Moon },
];

// each preview is drawn in its own theme's colours (a preview cannot follow the theme it previews); setup's look cards too
export const LOOKS = {
  light: { page: "#ffffff", rail: "#f4f4f5", line: "#d4d4d8", soft: "#e4e4e7", edge: "#e4e4e7" },
  dark: { page: "#0b0b10", rail: "#111116", line: "#3f3f46", soft: "#27272a", edge: "#27272a" },
};
type Look = keyof typeof LOOKS;

/** The app in small: the side rail with the current tool, a heading and a card of rows. The accent is the live one. */
function Preview({ look }: { look: Look }) {
  const c = LOOKS[look];
  const line = (w: string, colour = c.line) => <span className="h-1.5 rounded-full" style={{ width: w, background: colour }} />;
  const row = (w: string, on: boolean) => (
    <span className="flex items-center justify-between px-2 py-1.5">
      {line(w)}
      <span className={cn("h-2 w-3.5 rounded-full", on && "bg-violet-500")} style={on ? undefined : { background: c.soft }} />
    </span>
  );
  return (
    <span className="absolute inset-0 flex" style={{ background: c.page }}>
      <span className="flex w-[30%] flex-col gap-1.5 p-2" style={{ background: c.rail, borderRight: `1px solid ${c.edge}` }}>
        <span className="mb-1 h-2.5 rounded" style={{ background: c.soft }} />
        <span className="h-1.5 w-4/5 rounded-full bg-violet-500" />
        {line("60%")}
        {line("75%")}
        {line("50%")}
      </span>
      <span className="flex flex-1 flex-col gap-2 p-2.5">
        {line("35%")}
        <span className="flex flex-col rounded-md" style={{ border: `1px solid ${c.edge}` }}>
          {row("45%", true)}
          <span className="h-px" style={{ background: c.edge }} />
          {row("60%", false)}
          <span className="h-px" style={{ background: c.edge }} />
          {row("40%", true)}
        </span>
      </span>
    </span>
  );
}

/** Settings → Appearance: the theme, the colour, chat-mode options, and what a Media Library clip opens in. */
export function AppearanceSection() {
  const { choice, setChoice, dark } = useShareTheme();
  const { chatBubble, chatWave } = useAppearance();
  const clipView = useClipView();
  return (
    <>
      <Section id="theme" title="Theme">
        <div role="radiogroup" aria-label="Theme" className="grid max-w-2xl grid-cols-3 gap-3">
          {OPTIONS.map((o) => {
            const on = choice === o.id;
            const Icon = o.icon;
            return (
              <button
                key={o.id}
                type="button"
                role="radio"
                aria-checked={on}
                onClick={() => setChoice(o.id)}
                className={cn(
                  "flex flex-col gap-2.5 rounded-xl border p-2.5 text-left transition-colors",
                  on ? "border-violet-500 bg-violet-500/10" : "border-border/60 hover:bg-accent",
                )}
              >
                <span className="relative block aspect-[16/10] w-full overflow-hidden rounded-md border border-border/60">
                  {o.id === "system" ? (
                    <>
                      <Preview look="light" />
                      {/* the right half in dark: the theme follows the computer */}
                      <span className="absolute inset-0 [clip-path:inset(0_0_0_50%)]">
                        <Preview look="dark" />
                      </span>
                    </>
                  ) : (
                    <Preview look={o.id} />
                  )}
                </span>
                <span className="flex items-center gap-1.5 px-0.5 text-sm text-foreground">
                  <Icon className="size-3.5" /> {o.label}
                </span>
              </button>
            );
          })}
        </div>
      </Section>

      <Colour dark={dark} />

      <Section title="Chat mode">
        <Card>
          <Row
            id="chat-bubble"
            title="Floating chat button"
            description="The corner button to open the assistant. Still appears if a reply needs your approval."
            control={<Switch checked={chatBubble} aria-label="Floating chat button" onCheckedChange={(on) => void markSave(persistChatBubble(on))} />}
          />
          <Row
            id="chat-wave"
            title="Transition effect"
            description="A wave from the button when chat mode turns on or off."
            control={<Switch checked={chatWave} aria-label="Transition effect" onCheckedChange={(on) => void markSave(persistChatWave(on))} />}
          />
        </Card>
      </Section>

      <Section title="Media Library">
        <Card>
          <Row
            id="clip-view"
            title="Clip view"
            control={
              <SettingsSelect
                label="Clip view"
                value={clipView}
                onValueChange={(v) => void markSave(persistClipView(v as ClipView))}
                options={[
                  { value: "window", label: "Window" },
                  { value: "side", label: "Side panel" },
                ]}
              />
            }
          />
        </Card>
      </Section>

      <DefaultViews />
    </>
  );
}

/** Which tools this person has: a row only for a tool they can open (the Screen Recorder only in the Mac app). */
function hasTool(me: ReturnType<typeof useMe>, t: BrowseTool): boolean {
  if (t === "recorder") return canRecordScreen() && canUseTile(me, "record");
  return canUse(me, t === "finals" ? "media" : t);
}

/**
 * Default view: what each tool's list opens with, cards or rows, until the person picks one on its page. Picking here
 * also drops that page's own pick, so the change shows. Reset puts every tool back to ours.
 */
export function DefaultViews() {
  const me = useMe();
  const views = useDefaultViews();
  const tools = BROWSE_TOOLS.filter((t) => hasTool(me, t));
  if (!tools.length) return null;
  const changed = tools.some((t) => views[t] !== BROWSE_VIEWS[t].view);
  return (
    <Section
      id="default-view"
      title="Default view"
      action={
        changed && (
          <Button size="sm" variant="ghost" onClick={resetDefaultViews}>
            Reset
          </Button>
        )
      }
    >
      <Card>
        {tools.map((t) => (
          <Row
            key={t}
            title={BROWSE_VIEWS[t].label}
            control={
              <SettingsSelect
                label={`${BROWSE_VIEWS[t].label}: default view`}
                value={views[t]}
                onValueChange={(v) => void markSave(persistDefaultView(t, v === "list" ? "list" : "grid"))}
                options={[
                  { value: "grid", label: "Cards" },
                  { value: "list", label: "List" },
                ]}
              />
            }
          />
        ))}
      </Card>
    </Section>
  );
}

const COLOURS = Object.keys(PROJECT_COLORS) as ProjectColor[];
const fill = (c: ProjectColor) => `rgb(${PROJECT_COLORS[c].rgb})`;
const name = (c: ProjectColor) => c[0].toUpperCase() + c.slice(1);

/**
 * The colour the app wears: the current project's, one of the eight project colours, or a colour of the person's own
 * making (Custom). One choice, so picking a colour is
 * also what stops following the project. The glow behind Home is dark theme only: its switch sits in the heading's
 * line, so it comes and goes with the theme without moving anything under it.
 */
function Colour({ dark }: { dark: boolean }) {
  const { projectTint, homeGlow, ownColour } = useAppearance();
  const projects = useWorkspace((s) => s.projects);
  // the Project tile is not a colour of its own: a neutral tile with a dot for each colour the person's projects have
  // (the first four; the palette's before the first project), so it reads as "whatever the project is"
  const theirs = [...new Set(projects.map((p) => projectColor(p, projects)))];
  const dots = (theirs.length ? theirs : COLOURS).slice(0, 4);
  // Custom: a colour of the person's own, picked in the computer's colour panel; the app follows it while it is dragged
  const picker = useRef<HTMLInputElement>(null);
  const custom = isHexColour(ownColour) ? ownColour : null;
  const openPicker = () => {
    const el = picker.current;
    if (!el) return;
    if (!custom) persistOwnColour(el.value);
    if (typeof el.showPicker === "function") el.showPicker();
    else el.click();
  };
  const tile = (key: string, label: string, on: boolean, pick: () => void, swatch: ReactNode) => (
    <button
      key={key}
      type="button"
      role="radio"
      aria-checked={on}
      onClick={pick}
      className={cn(
        "flex w-[4.5rem] flex-col items-center gap-1.5 rounded-xl border p-2 text-xs transition-colors",
        on ? "border-violet-500 bg-violet-500/10 text-foreground" : "border-border/60 text-muted-foreground hover:bg-accent",
      )}
    >
      <span className="flex h-9 w-full overflow-hidden rounded-md">{swatch}</span>
      {label}
    </button>
  );
  return (
    <Section
      id="colour"
      title="Colour"
      action={
        dark && (
          <label data-settings-row="background-glow" className="flex cursor-pointer items-center gap-2 text-sm text-muted-foreground">
            Glow behind Home
            <Switch checked={homeGlow} aria-label="Glow behind Home" onCheckedChange={(on) => void markSave(persistHomeGlow(on))} />
          </label>
        )
      }
    >
      <div role="radiogroup" aria-label="Colour" className="flex flex-wrap gap-2">
        {tile(
          "project",
          "Workspace",
          projectTint,
          () => void markSave(persistProjectTint(true)),
          <span className="flex flex-1 items-center justify-center bg-muted">
            {dots.map((c, i) => (
              <span key={c} className={cn("size-4 rounded-full ring-2 ring-muted", i > 0 && "-ml-1.5")} style={{ background: fill(c) }} />
            ))}
          </span>,
        )}
        {COLOURS.map((c) =>
          tile(c, name(c), !projectTint && ownColour === c, () => void markSave(persistOwnColour(c)), <span className="flex-1" style={{ background: fill(c) }} />),
        )}
        {tile(
          "custom",
          "Custom",
          !projectTint && !!custom,
          openPicker,
          // before one is picked: every hue, so the tile reads as "any colour"
          <span className="flex-1" style={{ background: custom ?? "conic-gradient(#ef4444, #f59e0b, #84cc16, #14b8a6, #0ea5e9, #8b5cf6, #ec4899, #ef4444)" }} />,
        )}
        <input
          ref={picker}
          type="color"
          tabIndex={-1}
          aria-label="Custom colour"
          className="sr-only"
          value={custom ?? "#7c3aed"}
          onChange={(e) => void markSave(persistOwnColour(e.target.value))}
        />
      </div>
    </Section>
  );
}
