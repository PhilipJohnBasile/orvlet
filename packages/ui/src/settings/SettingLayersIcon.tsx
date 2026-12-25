// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3193: the layers icon next to a layered setting. It shows where the value comes from (default, this device or
// project) and opens the chain, with Reset to inherit for a project that holds its own value.
import { useState } from "react";
import { Layers } from "lucide-react";
import { SOURCE_LABELS, type ResolvedSetting, type SettingSource } from "@orvlet/shared/settings-scope";
import { Button } from "@/components/ui/button.js";

export function SettingLayersIcon<T>({
  resolved,
  mixed = false,
  format,
  onReset,
  overridingProjects,
  onResetAll,
}: {
  resolved: ResolvedSetting<T> | null;
  mixed?: boolean;
  format: (value: T) => string;
  onReset?: (() => void) | undefined;
  /** Row 3209: on the device target, the projects holding their own value above the device layer. */
  overridingProjects?: readonly string[] | undefined;
  onResetAll?: (() => void) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const source: SettingSource | "mixed" = mixed ? "mixed" : (resolved?.source ?? "default");
  return (
    <span className="relative inline-flex items-center gap-1" data-testid="setting-layers" data-source={source}>
      <button
        type="button"
        aria-label="Where this value comes from"
        aria-expanded={open}
        data-testid="setting-layers-toggle"
        className="inline-flex items-center gap-1 rounded-md border border-border px-1.5 py-0.5 text-ui-sm text-foreground-subtle hover:bg-surface-hover"
        onClick={() => setOpen((value) => !value)}
      >
        <Layers className="size-3.5" aria-hidden="true" />
        <span data-testid="setting-layers-source">{mixed ? "Mixed" : SOURCE_LABELS[source === "mixed" ? "default" : source]}</span>
      </button>
      {open ? (
        <div role="dialog" aria-label="Setting layers" data-testid="setting-layers-popover" className="absolute right-0 top-full z-20 mt-1 w-64 rounded-md border border-border bg-card p-2 text-ui-sm shadow-md">
          {mixed || !resolved ? (
            <p className="text-foreground-subtle">The targets hold different values. Choose one target to see its layers.</p>
          ) : (
            <ul className="flex flex-col gap-1">
              {resolved.chain.map((entry) => (
                <li key={entry.source} data-layer={entry.source} data-active={entry.source === resolved.source ? "true" : "false"} className="flex items-center justify-between gap-2">
                  <span className={entry.source === resolved.source ? "font-medium text-foreground" : "text-foreground-subtle"}>{SOURCE_LABELS[entry.source]}</span>
                  <span className="tabular-nums">{entry.value === undefined ? "inherits" : format(entry.value)}</span>
                </li>
              ))}
            </ul>
          )}
          {overridingProjects && overridingProjects.length > 0 ? (
            <div className="mt-2" data-testid="setting-layers-overriding">
              <p className="text-foreground-subtle">Overridden in:</p>
              <ul className="mt-0.5 flex flex-col gap-0.5">
                {overridingProjects.map((label) => (
                  <li key={label} className="font-medium text-foreground">{label}</li>
                ))}
              </ul>
              {onResetAll ? (
                <Button type="button" size="sm" variant="outline" className="mt-2 w-full" data-testid="setting-layers-reset-all" onClick={() => { onResetAll(); setOpen(false); }}>
                  Reset all
                </Button>
              ) : null}
            </div>
          ) : null}
          {onReset ? (
            <Button type="button" size="sm" variant="outline" className="mt-2 w-full" data-testid="setting-layers-reset" onClick={() => { onReset(); setOpen(false); }}>
              Reset to inherit
            </Button>
          ) : null}
        </div>
      ) : null}
    </span>
  );
}
