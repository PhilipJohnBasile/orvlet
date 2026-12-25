import { useId } from "react";
import type { OrvletAutomationRunBudget } from "@orvlet/shared";
import { parseTokenAmount, parseUsdAmount } from "@orvlet/shared/model-cost";
import { Input } from "@/components/ui/input.js";
import { cn } from "@/components/lib/utils.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

export interface AutomationBudgetDraft {
  tokens: string;
  cost: string;
}

export function automationBudgetDraftOf(
  budget: OrvletAutomationRunBudget | undefined,
): AutomationBudgetDraft {
  return {
    tokens: budget?.tokenBudget === undefined ? "" : String(budget.tokenBudget),
    cost: budget?.costBudgetUsd === undefined ? "" : String(budget.costBudgetUsd),
  };
}

/**
 * Parses the budget inputs (specs/model-cost-and-budgets.md "Automation budget"). Empty inputs
 * mean no limit; returns `null` when an input is not a valid positive amount.
 */
export function parseAutomationBudgetDraft(
  draft: AutomationBudgetDraft,
): OrvletAutomationRunBudget | undefined | null {
  const tokensText = draft.tokens.trim();
  const costText = draft.cost.trim();
  const tokenBudget = tokensText ? parseTokenAmount(tokensText) : undefined;
  const costBudgetUsd = costText ? parseUsdAmount(costText) : undefined;
  if ((tokensText && tokenBudget === undefined) || (costText && costBudgetUsd === undefined)) {
    return null;
  }
  if (tokenBudget === undefined && costBudgetUsd === undefined) return undefined;
  return {
    ...(tokenBudget === undefined ? {} : { tokenBudget }),
    ...(costBudgetUsd === undefined ? {} : { costBudgetUsd }),
  };
}

/** "Budget per run" inputs of the automation editor. */
export function AutomationBudgetFields({
  value,
  onChange,
  className,
  inputClassName,
}: {
  value: AutomationBudgetDraft;
  onChange: (value: AutomationBudgetDraft) => void;
  className?: string;
  inputClassName?: string;
}) {
  const { intl } = useOrvletIntl();
  const tokensId = useId();
  const costId = useId();
  const invalid = parseAutomationBudgetDraft(value) === null;
  return (
    <div className={className} data-automation-budget="">
      <div className="text-ui-base font-normal leading-5 text-foreground-subtle">
        {intl.formatMessage({ id: "automations.form.budget.label" })}
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div className="min-w-0 space-y-1">
          <label htmlFor={tokensId} className="block text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "automations.form.budget.tokens" })}
          </label>
          <Input
            id={tokensId}
            size="lg"
            inputMode="numeric"
            autoComplete="off"
            spellCheck={false}
            data-automation-budget-field="tokens"
            value={value.tokens}
            placeholder={intl.formatMessage({ id: "automations.form.budget.tokensPlaceholder" })}
            aria-invalid={Boolean(value.tokens.trim()) && parseTokenAmount(value.tokens.trim()) === undefined}
            onChange={(event) => onChange({ ...value, tokens: event.target.value })}
            className={cn("h-9 rounded-xl bg-input px-3 text-foreground", inputClassName)}
          />
        </div>
        <div className="min-w-0 space-y-1">
          <label htmlFor={costId} className="block text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "automations.form.budget.cost" })}
          </label>
          <Input
            id={costId}
            size="lg"
            inputMode="decimal"
            autoComplete="off"
            spellCheck={false}
            data-automation-budget-field="cost"
            value={value.cost}
            placeholder={intl.formatMessage({ id: "automations.form.budget.costPlaceholder" })}
            aria-invalid={Boolean(value.cost.trim()) && parseUsdAmount(value.cost.trim()) === undefined}
            onChange={(event) => onChange({ ...value, cost: event.target.value })}
            className={cn("h-9 rounded-xl bg-input px-3 text-foreground", inputClassName)}
          />
        </div>
      </div>
      <p className={cn("text-ui-sm", invalid ? "text-destructive" : "text-foreground-subtlest")}>
        {intl.formatMessage({
          id: invalid ? "automations.form.budget.invalid" : "automations.form.budget.help",
        })}
      </p>
    </div>
  );
}
