import { useState, type ReactNode } from "react";
import { ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { FormDialog, InUse, ListRow, RowMenu, SecretField, Status } from "./ui";
import type { SearchRowId } from "./search";
import { msg } from "./helpers";
import { KeyUsageDialog, usageLine, useServiceUsageLoad } from "./KeyUsage";
import { BudgetDialog, BudgetLines, budgetFor, canBudget, emptyBudget } from "./KeyBudget";

export interface KeyRowProps {
  id: SearchRowId;
  name: string;
  /** One line: the tools that use this key. */
  subtitle: string;
  where?: string;
  /** The person's own key is saved. */
  set: boolean;
  last4?: string;
  /** Shown read-only (a server key that is only in the .env, the Apify key from the .env): masked, no menu. */
  readOnly?: boolean;
  readOnlyText?: string;
  /**
   * The server's key serves this person (an admin's key from the .env or from Server keys). Shown masked as the
   * "Server key"; `…` → "Add key" saves the person's own, which then wins.
   */
  served?: { from: "env" | "settings"; last4: string };
  /** Saved, but not working: the words that say why (red). */
  broken?: string;
  /** The Remove confirm's sentence. */
  removeBody?: string;
  /** The key's env name ("APIFY_TOKEN" for Apify): its usage line and Usage dialog (KeyUsage.tsx). */
  service?: string;
  /** Saves a key, or removes it (null). A throw shows in the dialog's field. */
  save: (value: string | null) => Promise<unknown>;
}

const masked = (last4?: string) => <span className="font-mono text-xs text-muted-foreground">••••{last4 ?? ""}</span>;
/** A key that is there and not known to be broken: its last characters, then the kit's green state. A broken one has its red line instead. */
const inUse = (last4: string | undefined, broken?: string) => (
  <>
    {masked(last4)}
    {!broken && <InUse>Active</InUse>}
  </>
);

/**
 * One API key: the service, what uses it, the masked key with the green Active and a `…` menu when a key is there, and
 * [Add key] when it is not set. A key the server serves shows masked with "Server key" as the status, so the row keeps
 * the same height when the person saves their own (the status line stays: "Your key"). Saving opens a small dialog
 * with one field, a "Get a key" link and [Save].
 */
export function KeyRow({ id, name, subtitle, where, set, last4, readOnly, readOnlyText = "Set in the server's settings file (.env)", served, broken, removeBody, service, save }: KeyRowProps) {
  const [open, setOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [budgetOpen, setBudgetOpen] = useState(false);
  // asked once a key is added: a monthly budget, or No budget
  const [offer, setOffer] = useState(false);
  const { data: view, refresh } = useServiceUsageLoad();
  const used = service ? usageLine(view, service) : null;
  // the budget of the key in use: the person's own, else the server's that serves them (an admin's)
  const whose = set && !readOnly ? "own" : "server";
  const budget = service && canBudget(service) && (set || served || readOnly) ? (budgetFor(view, service, whose) ?? emptyBudget(service, whose)) : null;
  const anyBudget = !!budget && (budget.budget !== null || budget.workspaces.some((w) => w.budget !== null));
  const usageItem = [
    ...(service ? [{ label: "Usage", onSelect: () => setUsageOpen(true) }] : []),
    ...(budget ? [{ label: "Monthly budget", onSelect: () => setBudgetOpen(true) }] : []),
  ];
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const status: ReactNode = readOnly ? (
    <Status>{readOnlyText}</Status>
  ) : broken ? (
    <Status tone="broken">{broken}</Status>
  ) : served ? (
    <Status>{set ? "Your key" : "Server key"}</Status>
  ) : undefined;
  // the last 30 days and the service's own limit, under the status; it opens the key's usage by tool
  const usage = (used || anyBudget) && (
    <>
      {used && (
        <button type="button" className="block max-w-full truncate text-left text-xs text-muted-foreground hover:text-foreground hover:underline" onClick={() => setUsageOpen(true)}>
          {used}
        </button>
      )}
      {anyBudget && <BudgetLines b={budget!} />}
    </>
  );

  const actions: ReactNode = readOnly ? (
    last4 ? (
      <>
        {inUse(last4, broken)}
        {usageItem.length > 0 && <RowMenu label={`${name} actions`} items={usageItem} />}
      </>
    ) : undefined
  ) : set ? (
    <>
      {inUse(last4, broken)}
      <RowMenu
        label={`${name} actions`}
        items={[
          ...usageItem,
          { label: "Change key", onSelect: () => setOpen(true) },
          {
            label: "Remove key",
            destructive: true,
            confirm: {
              title: `Remove the ${name} key?`,
              body: served ? "The server key is used again." : (removeBody ?? "The tools that use it stop."),
              ok: "Remove",
            },
            onSelect: async () => {
              await save(null);
            },
          },
        ]}
      />
    </>
  ) : served ? (
    <>
      {inUse(served.last4, broken)}
      <RowMenu label={`${name} actions`} items={[...usageItem, { label: "Add key", onSelect: () => setOpen(true) }]} />
    </>
  ) : (
    <Button size="sm" variant="outline" className="max-sm:min-h-11" onClick={() => setOpen(true)}>
      Add key
    </Button>
  );

  const submit = async () => {
    const v = value.trim();
    if (!v) return;
    setBusy(true);
    setError(null);
    try {
      await save(v);
      setValue("");
      setOpen(false);
      // a new key (not a changed one) that can take a budget: ask for one now, No budget leaves it unset
      if (!set && canBudget(service)) {
        void refresh().catch(() => {});
        setOffer(true);
      }
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <ListRow wrap id={id} title={name} subtitle={subtitle} status={status || usage ? <>{status}{usage}</> : undefined} actions={actions} />
      {service && <KeyUsageDialog service={service} name={name} open={usageOpen} onOpenChange={setUsageOpen} />}
      {budget && <BudgetDialog name={name} b={budget} open={budgetOpen} onOpenChange={setBudgetOpen} saved={() => refresh().catch(() => {})} />}
      {service && canBudget(service) && (
        <BudgetDialog name={name} b={budgetFor(view, service, "own") ?? emptyBudget(service, "own")} open={offer} onOpenChange={setOffer} saved={() => refresh().catch(() => {})} offer />
      )}
      <FormDialog
        open={open}
        onOpenChange={(o) => {
          setOpen(o);
          if (!o) {
            setValue("");
            setError(null);
          }
        }}
        title={set ? `Change ${name} key` : served ? `Add your ${name} key` : `Add ${name} key`}
        submitLabel="Save"
        onSubmit={submit}
        busy={busy}
      >
        <SecretField
          label={`${name} key`}
          value={value}
          onChange={(v) => {
            setValue(v);
            setError(null);
          }}
          last4={set ? last4 : undefined}
          placeholder="Paste the key"
          error={error ?? undefined}
        />
        {where && (
          <a href={where} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs underline underline-offset-2">
            Get a key <ExternalLink className="size-3" />
          </a>
        )}
      </FormDialog>
    </>
  );
}
