// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Settings → Local models → Orvlet Engine → Runtime defaults: engine-wide default thinking budget
// (specs/reasoning-early-close-loop-guard-rows3083-3085.md, row 3085).
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

const MIN_BUDGET = 1;
const MAX_BUDGET = 1_048_576;

export function parseDefaultThinkingBudgetInput(
  raw: string,
): { ok: true; value: number | undefined } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: true, value: undefined };
  if (!/^\d+$/u.test(trimmed)) {
    return { ok: false, error: `Enter a whole number between ${MIN_BUDGET} and ${MAX_BUDGET.toLocaleString("en-US")}, or leave blank for no cap.` };
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < MIN_BUDGET || parsed > MAX_BUDGET) {
    return { ok: false, error: `Enter a whole number between ${MIN_BUDGET} and ${MAX_BUDGET.toLocaleString("en-US")}, or leave blank for no cap.` };
  }
  return { ok: true, value: parsed };
}

export function EngineDefaultThinkingBudgetRow() {
  const { settings, update } = useSettings();
  const stored = settings?.orvletEngineDefaultThinkingBudget;
  const [draft, setDraft] = useState(stored !== undefined ? String(stored) : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(stored !== undefined ? String(stored) : "");
    setError(null);
  }, [stored]);

  const parsed = parseDefaultThinkingBudgetInput(draft);
  const dirty = parsed.ok ? parsed.value !== stored : true;

  const save = async (nextValue: number | null) => {
    setBusy(true);
    setError(null);
    try {
      await update({ orvletEngineDefaultThinkingBudget: nextValue });
      toast(
        nextValue === null
          ? "Default thinking budget cleared (uncapped)."
          : `Default thinking budget set to ${nextValue.toLocaleString("en-US")} tokens.`,
      );
    } catch (saveError) {
      logger.warn("[local-models] saving default thinking budget failed", saveError);
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setBusy(false);
    }
  };

  const handleSave = () => {
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    void save(parsed.value ?? null);
  };

  return (
    <div className="border-t border-border" data-testid="engine-default-thinking-budget-row">
      <SettingsRow
        label="Default thinking budget"
        description="Caps model-origin thinking tokens for thinking requests that do not set their own budget. Leave blank for no cap; per-request budgets always win."
        control={
          <div className="flex flex-wrap items-center gap-2">
            <Input
              aria-label="Default thinking budget (tokens)"
              inputMode="numeric"
              placeholder="No cap"
              className="w-32 font-mono"
              value={draft}
              disabled={busy}
              data-testid="engine-default-thinking-budget-input"
              onChange={(event) => {
                setDraft(event.target.value);
                setError(null);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && dirty && !busy) handleSave();
              }}
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy || !dirty}
              data-testid="engine-default-thinking-budget-save"
              onClick={handleSave}
            >
              Save
            </Button>
            {stored !== undefined ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                data-testid="engine-default-thinking-budget-clear"
                onClick={() => void save(null)}
              >
                Clear
              </Button>
            ) : null}
          </div>
        }
      />
      {error ? (
        <p role="alert" className="px-4 pb-3 text-ui-sm text-destructive" data-testid="engine-default-thinking-budget-error">
          {error}
        </p>
      ) : null}
    </div>
  );
}
