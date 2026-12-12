import type { ReactNode } from "react";
import { Link } from "react-router";
import { ChevronRight, Terminal } from "lucide-react";
import { noPlanLine, PLANS, planFromCli } from "@contracts/plans";
import { DRIVERS, type Driver, type MacReport, type ProviderCheck, type ProviderInstance, type ProviderSettings } from "@contracts/providers";
import { Switch } from "@/components/ui/switch";
import { SIGN_IN_ERROR_RE } from "@/lib/providers";
import { cn } from "@/lib/utils";
import { hasProviderLogo, ProviderLogo } from "./ProviderLogos";
import { Status, StatusDot } from "./ui";

export interface ProviderStatus {
  /** attention = the person must act (amber, with the button that fixes it); broken = a check failed (red); neutral = a fact or nothing */
  tone: "attention" | "broken" | "neutral";
  text: string;
  /** the button that fixes it, shown beside the switch: a sign-in, an install, or a new test */
  action?: "sign-in" | "install" | "test";
}

/**
 * One AI's status line, the first that applies: the tool not installed on its online computer (on or off: it can't be
 * switched on before it is installed), switched off (nothing: the switch says it), a tool the Mac app can't run, a
 * computer that is offline, a failed check, signed out, signed in (its plan, else nothing). `report` = the computer has
 * reported at all; `found` = what it reported for this tool.
 */
export function providerStatus(o: {
  enabled: boolean;
  runs: boolean;
  online: boolean;
  report: boolean;
  found?: MacReport["drivers"][number];
  /** when the computer last reported (ms): a result newer than that outranks a "not signed in" from the report */
  reportAt?: number;
  check?: ProviderCheck;
}): ProviderStatus {
  if (o.runs && o.online && o.report && !o.found?.installed) return { tone: "attention", text: "Not installed", action: "install" };
  if (!o.enabled) return { tone: "neutral", text: "" };
  if (!o.runs) return { tone: "neutral", text: "Not supported by the Mac app" };
  if (!o.online) return { tone: "neutral", text: "Computer offline" };
  const answeredSinceReport = !!o.check?.ok && (o.reportAt === undefined || o.check.at >= o.reportAt);
  if (o.found?.signedIn === false && !answeredSinceReport) return { tone: "attention", text: "Needs sign-in", action: "sign-in" };
  if (o.check && !o.check.ok) {
    // the account itself turned away (no plan that includes this AI): said as setup says it, with no retry to offer
    const noPlan = noPlanLine(o.check.error ?? "");
    if (noPlan) return { tone: "attention", text: noPlan };
    // the plain reason is in the detail; a sign-in problem gets its fix on the row
    // "Authentication required": Antigravity with no Google sign-in in its profile; "not signed in": the Mac app's own words
    const signIn = SIGN_IN_ERROR_RE.test(o.check.error ?? "");
    const computer = /did not pick up|is offline|stopped answering/i.test(o.check.error ?? "");
    if (signIn && !computer) return { tone: "attention", text: "Needs sign-in", action: "sign-in" };
    return { tone: "broken", text: computer ? "Computer offline" : "Test failed", action: "test" };
  }
  // it works, with something to know (a plan limit and when it resets): said plainly, nothing to press
  if (o.check?.ok && o.check.note) return { tone: "neutral", text: o.check.note };
  // Claude's report says "max default_claude_max_5x": its plan's own name; another AI's tier as it says it
  const claude = o.found?.driver === "claude" ? PLANS.find((p) => p.id === planFromCli(o.found?.plan))?.label : undefined;
  if (o.found?.signedIn && o.found.plan) return { tone: "neutral", text: `${claude ?? `${o.found.plan.charAt(0).toUpperCase()}${o.found.plan.slice(1)}`} plan` };
  return { tone: "neutral", text: "" };
}

/** The settings with one provider changed and the rest left as they are. */
export function withInstance(set: ProviderSettings, id: string, patch: Partial<ProviderInstance>): ProviderSettings {
  return { ...set, instances: set.instances.map((i) => (i.id === id ? { ...i, ...patch } : i)) };
}

/** A tool's mark: its logo; the Local command gets a terminal glyph; only a tool no one drew falls back to two letters. */
export function DriverMark({ driver, className }: { driver: Driver; className?: string }) {
  if (driver === "acp") return <Terminal aria-hidden className={cn("size-4 text-muted-foreground", className)} />;
  if (hasProviderLogo(driver)) return <ProviderLogo driver={driver} className={cn("size-4", className)} />;
  const label = DRIVERS.find((x) => x.id === driver)?.label ?? driver;
  return (
    <span aria-hidden className={cn("flex size-4 items-center justify-center text-[9px] font-semibold text-muted-foreground", className)}>
      {label.slice(0, 2)}
    </span>
  );
}

export function ProviderMark({ inst, className }: { inst: ProviderInstance; className?: string }) {
  return <DriverMark driver={inst.driver} className={className} />;
}

/** Selection opens the editor. The switch and default marker describe different settings. */
export function ProviderInstanceCard({
  inst, status, version, selected, href, action, onToggle, isDefault, model, checking, desktop, tested,
}: {
  inst: ProviderInstance;
  status: ProviderStatus;
  version?: string;
  selected?: boolean;
  isDefault?: boolean;
  model?: string;
  checking?: boolean;
  desktop?: boolean;
  tested?: boolean;
  href?: string;
  action?: ReactNode;
  onToggle?: (on: boolean) => void;
}) {
  const detail = checking ? "Testing…" : status.text || (inst.enabled ? model || "Not tested" : "Off");
  const toggle = action ?? (onToggle && (status.action !== "install" || inst.enabled) && (
    <Switch checked={inst.enabled} onCheckedChange={onToggle} aria-label={`Use ${inst.name}`} />
  ));
  if (desktop && href) {
    const text = checking ? "Testing…" : status.text || (!inst.enabled ? "Off" : tested ? "Tested" : "Not tested");
    return (
      <div className="mac-provider-row">
        <Link to={href} replace>
          <ProviderMark inst={inst} className="size-5" />
          <span>
            <span className="flex flex-wrap items-center gap-x-2 font-medium">
              {inst.name}
              {isDefault && <span className="mac-provider-default">Default</span>}
            </span>
            <span className="text-xs text-muted-foreground">{model}</span>
          </span>
          <span className="mac-provider-status">
            {!checking && status.tone !== "neutral" ? <Status tone={status.tone}>{text}</Status> : text}
          </span>
          <ChevronRight aria-hidden className="size-4 text-muted-foreground" />
        </Link>
        {toggle}
      </div>
    );
  }
  const content = (
    <>
      <ProviderMark inst={inst} className="mt-0.5 size-[1.125rem] shrink-0" />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="truncate text-sm font-medium">{inst.name}</span>
          {version && <span className="shrink-0 font-mono text-[11px] text-muted-foreground">v{version}</span>}
        </span>
        <span className={cn("mt-0.5 flex items-start gap-1.5 text-xs leading-4 text-muted-foreground", !checking && status.tone === "broken" && "text-red-600 dark:text-red-400")}>
          {!checking && status.tone !== "neutral" && <span className="flex h-4 items-center"><StatusDot tone={status.tone} /></span>}
          <span className="line-clamp-2 break-words" title={detail}>{detail}</span>
        </span>
        {isDefault && <span className="mt-1 block text-[11px] font-medium text-foreground/80">Default</span>}
      </span>
    </>
  );
  const style = "flex min-w-0 flex-1 items-start gap-2.5 py-3 pl-4 pr-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
  return (
    <div className={cn("relative flex items-center pr-3 transition-colors", selected ? "bg-accent before:absolute before:inset-y-2 before:left-0 before:w-[3px] before:rounded-r-full before:bg-primary" : "hover:bg-muted/60")}>
      {href ? (
        <Link to={href} aria-label={`Select ${inst.name}`} aria-current={selected ? "page" : undefined} className={style}>
          {content}
        </Link>
      ) : <div className={style}>{content}</div>}
      {toggle}
    </div>
  );
}
