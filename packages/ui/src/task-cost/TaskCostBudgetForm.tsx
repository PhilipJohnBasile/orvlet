import { useState } from "react";
import type { OrvletTaskAiUsage } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

export interface TaskBudgetLimits {
  maxTotalTokens?: number;
  maxCostUsd?: number;
  maxDurationMs?: number;
}

const positive = (text: string): number | undefined => {
  const value = Number(text);
  return text.trim() !== "" && Number.isFinite(value) && value > 0 ? value : undefined;
};

/**
 * The budget of a task across every AI and child (specs/multi-ai-chat.md, row 3231): tokens, cost in US dollars and minutes. Reaching
 * any limit stops new work and the task says why; usage an AI did not report is never counted as zero.
 */
export function TaskCostBudgetForm({
  budget,
  onSave,
}: {
  budget: OrvletTaskAiUsage["budget"];
  onSave: (limits: TaskBudgetLimits | null) => Promise<void>;
}) {
  const { intl } = useOrvletIntl();
  const [tokens, setTokens] = useState(budget?.maxTotalTokens !== undefined ? String(budget.maxTotalTokens) : "");
  const [cost, setCost] = useState(budget?.maxCostUsd !== undefined ? String(budget.maxCostUsd) : "");
  const [minutes, setMinutes] = useState(budget?.maxDurationMs !== undefined ? String(Math.round(budget.maxDurationMs / 60_000)) : "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (limits: TaskBudgetLimits | null) => {
    setSaving(true);
    setError(null);
    try {
      await onSave(limits);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };
  const limits: TaskBudgetLimits = {
    ...(positive(tokens) !== undefined ? { maxTotalTokens: Math.floor(positive(tokens)!) } : {}),
    ...(positive(cost) !== undefined ? { maxCostUsd: positive(cost)! } : {}),
    ...(positive(minutes) !== undefined ? { maxDurationMs: Math.round(positive(minutes)! * 60_000) } : {}),
  };
  const field = (id: string, label: string, value: string, set: (next: string) => void, testId: string) => (
    <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
      {label}
      <Input type="number" min={0} className="w-32" aria-label={label} data-testid={testId} value={value} disabled={saving} onChange={(event) => set(event.target.value)} />
    </label>
  );
  return (
    <div className="space-y-2 rounded-md border border-border px-3 py-2" data-task-budget-form="">
      <p className="text-ui-sm font-medium text-foreground-subtle">{intl.formatMessage({ id: "chat.cost.budget" })}</p>
      <p className="text-ui-sm text-foreground-subtlest">{intl.formatMessage({ id: "chat.cost.budgetHint" })}</p>
      <div className="flex flex-wrap items-end gap-3">
        {field("tokens", intl.formatMessage({ id: "chat.cost.budgetTokens" }), tokens, setTokens, "task-budget-tokens")}
        {field("cost", intl.formatMessage({ id: "chat.cost.budgetCost" }), cost, setCost, "task-budget-cost")}
        {field("minutes", intl.formatMessage({ id: "chat.cost.budgetMinutes" }), minutes, setMinutes, "task-budget-minutes")}
        <Button type="button" size="sm" disabled={saving || Object.keys(limits).length === 0} data-testid="task-budget-save" onClick={() => void save(limits)}>
          {intl.formatMessage({ id: "chat.cost.budgetSave" })}
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={saving || !budget} data-testid="task-budget-clear" onClick={() => void save(null)}>
          {intl.formatMessage({ id: "chat.cost.budgetClear" })}
        </Button>
      </div>
      {budget ? (
        <p className="text-ui-sm text-foreground" data-testid="task-budget-status" data-state={budget.state}>
          {budget.state === "reached"
            ? budget.reason
            : budget.state === "unverifiable"
              ? budget.reason
              : intl.formatMessage({ id: "chat.cost.budgetOk" })}
        </p>
      ) : null}
      {error ? <p className="text-ui-sm text-destructive" role="alert">{error}</p> : null}
    </div>
  );
}
