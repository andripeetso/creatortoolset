import type { ReactNode } from "react";
import { Link } from "react-router";
import { Terminal } from "lucide-react";
import { noPlanLine, PLANS, planFromCli } from "@contracts/plans";
import { DRIVERS, type Driver, type MacReport, type ProviderCheck, type ProviderInstance, type ProviderSettings } from "@contracts/providers";
import { Switch } from "@/components/ui/switch";
import { SIGN_IN_ERROR_RE } from "@/lib/providers";
import { cn } from "@/lib/utils";
import { hasProviderLogo, ProviderLogo } from "./ProviderLogos";
import { ListRow, Status } from "./ui";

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

/**
 * Whether the Mac reports a custom API endpoint for this provider's Claude folder. The folder is matched by its last
 * name, since an instance keeps the path as it was picked; an empty home is the default ~/.claude.
 */
export function hasCustomEndpoint(report: MacReport | null, inst: ProviderInstance): boolean {
  if (inst.driver !== "claude" || !report) return false;
  const folderName = (p: string) => p.replace(/\/+$/, "").split("/").pop() ?? "";
  const want = inst.home ? folderName(inst.home) : ".claude";
  return report.homes.some((h) => h.driver === "claude" && h.customEndpoint === true && folderName(h.home) === want);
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

/** Every AI row is this tall, with or without a status line, so the list never changes height when a status does. */
export const PROVIDER_ROW = "h-[4.5rem]";

/**
 * A provider's row in the list: its logo, name and version, one status line, the button its status needs, and the
 * on/off switch (none while it is not installed: Install takes its place). The name is the link to its detail.
 * `onToggle` absent = a read-only row (the team's AI).
 */
export function ProviderInstanceCard({
  inst,
  status,
  version,
  selected,
  href,
  action,
  onToggle,
}: {
  inst: ProviderInstance;
  status: ProviderStatus;
  version?: string;
  selected?: boolean;
  /** the detail's address; the name links there (absent: nothing to open) */
  href?: string;
  /** the button the status needs (Sign in, Install) */
  action?: ReactNode;
  onToggle?: (on: boolean) => void;
}) {
  return (
    <ListRow
      className={cn(PROVIDER_ROW, "relative", selected && "bg-accent")}
      icon={<ProviderMark inst={inst} />}
      title={
        <>
          {href ? (
            <Link to={href} className="rounded-sm outline-none after:absolute after:inset-0 focus-visible:ring-2 focus-visible:ring-ring">
              {inst.name}
            </Link>
          ) : (
            inst.name
          )}
          {version && <span className="ml-2 font-mono text-xs font-normal text-muted-foreground">v{version}</span>}
        </>
      }
      // the status line is always there (empty when fine), so the name does not move when a status comes or goes
      status={status.text ? <Status tone={status.tone === "neutral" ? undefined : status.tone}>{status.text}</Status> : <span className="block min-h-4" />}
      actions={
        <div className="relative z-10 flex items-center gap-2">
          {/* the chosen AI's button is in its settings beside the list (from `lg`, where both are on screen) */}
          {action && <span className={cn("flex items-center", selected && "lg:hidden")}>{action}</span>}
          {/* not installed: no switch, Install in its place. One that is on with no Install here keeps its switch, so it can be turned off */}
          {onToggle && (status.action !== "install" || (inst.enabled && !action)) && <Switch checked={inst.enabled} onCheckedChange={onToggle} aria-label={`Use ${inst.name}`} />}
        </div>
      }
    />
  );
}
