// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Settings > Diagnostics: the local card-refusal log (row 1954). Recent refused answer cards
// with per-model counts and a clear button; everything shown lives only on this Mac.
import { Trash2Icon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { cardRefusalCountsByModel } from "@/lib/cardRefusalLog.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { useCardRefusalLogStore } from "@/store/cardRefusalLogStore.js";

const RECENT_SHOWN = 12;

export function CardRefusalsSettings() {
  const { intl } = useOrvletIntl();
  const log = useCardRefusalLogStore((state) => state.log);
  const clear = useCardRefusalLogStore((state) => state.clear);
  const t = (id: string, values?: Record<string, string | number>) =>
    intl.formatMessage({ id }, values);
  const counts = cardRefusalCountsByModel(log);
  const recent = [...log.entries].slice(-RECENT_SHOWN).reverse();

  return (
    <SettingsSubsection
      title={t("settings.diagnostics.cardRefusalsGroup")}
      description={t("settings.diagnostics.cardRefusalsGroupDescription")}
    >
      {log.entries.length === 0 ? (
        <p className="text-ui-base text-foreground-subtle" data-testid="card-refusals-empty">
          {t("settings.diagnostics.cardRefusalsEmpty")}
        </p>
      ) : (
        <div className="space-y-4">
          <div>
            <p className="mb-1 text-ui-sm font-medium text-foreground">
              {t("settings.diagnostics.cardRefusalsByModel")}
            </p>
            <ul className="space-y-0.5 text-ui-sm text-foreground-subtle">
              {counts.map(({ model, count }) => (
                <li key={model} className="font-mono">
                  {model} — {count}
                </li>
              ))}
            </ul>
          </div>
          <ul className="space-y-1 text-ui-sm text-foreground-subtle" data-testid="card-refusals-recent">
            {recent.map((entry, index) => (
              <li key={`${entry.at}-${index}`} className="font-mono break-all">
                {new Date(entry.at).toLocaleString()} · {entry.model} · {entry.profile} · {entry.cardType}
                {entry.firstFieldPath ? ` · ${entry.firstFieldPath}` : ""}
              </li>
            ))}
          </ul>
          <Button
            type="button"
            size="lg"
            variant="outline"
            data-testid="card-refusals-clear"
            onClick={clear}
          >
            <Trash2Icon className="size-4" />
            {t("settings.diagnostics.cardRefusalsClear")}
          </Button>
        </div>
      )}
    </SettingsSubsection>
  );
}
