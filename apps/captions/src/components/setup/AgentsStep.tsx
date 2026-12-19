import type { ReactNode } from "react";
import { Link } from "react-router";
import { hasThisMac, useThisMac } from "@/components/settings/ThisMacSection";
import { HelperPair } from "./HelperStep";
import { Button } from "@/components/ui/button";
import { Check } from "lucide-react";
import { ProviderLogo } from "@/components/settings/ProviderLogos";
import { useAuth } from "@/lib/auth";
import { AiPanel, ROW_NAME, ROW_SUB } from "@/components/setup/AiPanel";
import { HERE } from "@/components/setup/ConnectStep";
import { useComputers, type ComputerInfo } from "./computers";

const AGENTS = ["codex", "claude", "antigravity", "gemini"] as const;
const ROW = "flex items-start gap-3 rounded-xl border border-border/60 bg-card/40 px-4 py-3";

/**
 * One other computer's AIs, as it reports them. Install and sign-in run on that computer's own app, so a missing
 * AI is only named here: its Agents step installs it. Gemini CLI is listed only where its tool is installed.
 */
function remoteRows(c: ComputerInfo) {
  const agents = c.drivers.filter(
    (d) => (AGENTS as readonly string[]).includes(d.driver) && (d.driver !== "gemini" || d.installed),
  );
  if (!agents.length) return <p className="text-sm text-muted-foreground">No AI providers reported: open Creator Toolset on {c.name}.</p>;
  return (
    <ul className="space-y-2">
      {agents.map((d) => {
        const id = d.driver;
        return (
          <li key={d.driver} className={ROW}>
            <ProviderLogo driver={d.driver} className="mt-0.5 size-5" />
            <div className="min-w-0 flex-1 space-y-1">
              <p className="text-sm font-medium">{ROW_NAME[id]}</p>
              <p className="text-xs text-muted-foreground">{ROW_SUB[id]}</p>
              {!d.installed && <p className="text-xs">Not installed on {c.name}. Open Creator Toolset there and press Connect.</p>}
              {d.installed && d.signedIn === false && <p className="text-xs text-muted-foreground">Not signed in on {c.name} yet.</p>}
            </div>
            {d.installed && d.signedIn !== false && <Check aria-label={`${ROW_NAME[id]} is connected on ${c.name}`} className="mt-0.5 size-4 text-emerald-600 dark:text-emerald-400" />}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Stage 2, "Connect your AI": one section per computer that is picked on the Connect step. This computer's section
 * is the AI panel (it connects on a press); the other computers show what they report.
 */
export function AgentsStepView({
  here,
  others,
  picked,
  hosted = false,
  macApp = false,
  mine,
}: {
  here: string;
  others: ComputerInfo[];
  picked: ReadonlySet<string>;
  /** On a hosted server, the Mac app can offer its own runner, never the server’s. */
  hosted?: boolean;
  macApp?: boolean;
  mine: ReactNode;
}) {
  // hosted: every computer of the account is shown (the Connect picks don't apply to them)
  const shownOthers = hosted ? others : others.filter((c) => picked.has(c.id));
  const showHere = hosted ? macApp : picked.has(HERE);
  if (!showHere && !shownOthers.length)
    return hosted ? (
      <div className="flex flex-col items-start gap-3 rounded-xl border bg-card p-5">
        <p className="text-sm text-muted-foreground">Install Creator Toolset on the Mac where you use an AI provider.</p>
        <Button asChild>
          <a href="https://creatortoolset.com/download">Download the Mac app</a>
        </Button>
      </div>
    ) : (
      <p className="text-sm text-muted-foreground">No computer is picked. Go back and pick one to set up its AI.</p>
    );
  // a computer's name is a heading only when another computer is listed too; with this computer alone there is none
  const named = shownOthers.length > 0;
  return (
    <div className="space-y-6">
      {showHere && (
        <section className="space-y-3" aria-label={`AI on ${here}`}>
          {named && <h3 className="text-sm font-semibold">{here}</h3>}
          {mine}
        </section>
      )}
      {shownOthers.map((c) => (
        <section key={c.id} className="space-y-3" aria-label={`AI on ${c.name}`}>
          <h3 className="text-sm font-semibold">{c.name}</h3>
          {remoteRows(c)}
        </section>
      ))}
    </div>
  );
}

/** Stage 2 container: the computers (their saved copy first), with this computer's AI panel passed in as its section. */
export function AgentsStep({ picked, onConnectedChange }: { picked: ReadonlySet<string>; onConnectedChange?: (on: boolean) => void }) {
  const { data: view, error } = useComputers();
  const hosted = useAuth((s) => s.kind !== "mac");
  const macApp = hasThisMac();
  const mac = useThisMac(hosted && macApp);
  if (hosted && !macApp && !view && !error) return null;
  return (
    <AgentsStepView
      here={hosted ? "This Mac" : view?.here.name ?? "This computer"}
      others={(view?.others ?? []).filter((c) => !hosted || !macApp || c.id !== mac?.device)}
      macApp={macApp}
      picked={picked}
      hosted={hosted}
      mine={hosted ? <>
        <p className="text-sm text-muted-foreground">While Creator Toolset is open, this Mac can handle AI requests and video jobs for your account on this server.</p>
        {mac?.aiOn ? (
          <Button asChild><Link to="/settings/providers">Set up providers</Link></Button>
        ) : <HelperPair />}
        {(mac?.problem || mac?.lastError) && <p role="alert" className="text-sm text-destructive">{mac.problem || mac.lastError}</p>}
      </> : <AiPanel onConnectedChange={onConnectedChange} />}
    />
  );
}
