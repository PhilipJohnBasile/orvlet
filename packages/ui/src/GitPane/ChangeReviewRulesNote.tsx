// The repository review rules of a review (specs/change-review.md, "Repository review rules"): one
// status line, and the applied rules with their ids and source files in a disclosure.
import type { ChangeReviewRules } from "@orvlet/shared/change-review";
import { describeChangeReviewRules } from "@/lib/changeReview.js";

export function ChangeReviewRulesNote({ rules, testIdPrefix = "change-review" }: { rules: ChangeReviewRules | null; testIdPrefix?: string }) {
  const line = describeChangeReviewRules(rules);
  if (!rules || !line) return null;
  if (rules.status !== "applied" || rules.rules.length === 0) {
    return (
      <p className="text-ui-sm text-foreground-subtle" data-testid={`${testIdPrefix}-rules`} data-rules-status={rules.status}>
        {line}
      </p>
    );
  }
  return (
    <details className="text-ui-sm text-foreground-subtle" data-testid={`${testIdPrefix}-rules`} data-rules-status={rules.status}>
      <summary className="cursor-pointer">{line}</summary>
      <ul className="mt-1 flex flex-col gap-0.5 pl-4" data-testid={`${testIdPrefix}-rules-list`}>
        {rules.rules.map((rule) => (
          <li key={rule.id} className="list-disc text-foreground">
            <span className="font-mono">{rule.id}</span> {rule.text}{" "}
            <span className="text-foreground-subtle">({rule.source})</span>
          </li>
        ))}
      </ul>
    </details>
  );
}
