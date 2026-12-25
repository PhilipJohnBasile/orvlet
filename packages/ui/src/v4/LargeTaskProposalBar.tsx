// The one-tap mode offer for a larger task in an ordinary chat (rows 2770, 2777). The local
// classifier names the deliverables; the user may plan first or answer directly. It never switches
// the mode by itself.
import { LightbulbIcon, SparklesIcon } from "lucide-react";
import type { LargeTaskClassification } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

export function LargeTaskProposalBar({
  classification,
  onPlan,
  onAnswer,
  onDismiss,
}: {
  classification: LargeTaskClassification;
  onPlan: () => void;
  onAnswer: () => void;
  onDismiss: () => void;
}) {
  const { intl } = useOrvletIntl();
  const deliverables = classification.deliverables.join(", ");
  return (
    <div
      data-testid="large-task-proposal"
      role="region"
      aria-label={intl.formatMessage({ id: "chat.largeTask.region" })}
      className="mb-2 w-full rounded-xl border border-border bg-card px-3 py-2 text-ui-sm text-foreground"
    >
      <div className="flex items-start gap-2">
        <SparklesIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-foreground-subtle" />
        <div className="min-w-0 flex-1">
          <p className="font-medium">{intl.formatMessage({ id: "chat.largeTask.title" })}</p>
          <p className="text-foreground-subtle">
            {intl.formatMessage(
              { id: "chat.largeTask.detail" },
              { deliverables: deliverables || intl.formatMessage({ id: "chat.largeTask.generic" }) },
            )}
          </p>
          <p className="pt-0.5 text-ui-caption text-foreground-subtlest" data-testid="large-task-classifier">
            {intl.formatMessage({ id: "chat.largeTask.classifier" })}
          </p>
        </div>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2 pl-6">
        <Button type="button" size="sm" data-testid="large-task-plan" onClick={onPlan}>
          <LightbulbIcon aria-hidden className="mr-1 size-3.5" />
          {intl.formatMessage({ id: "chat.largeTask.plan" })}
        </Button>
        <Button type="button" size="sm" variant="ghost" data-testid="large-task-answer" onClick={onAnswer}>
          {intl.formatMessage({ id: "chat.largeTask.answer" })}
        </Button>
        <Button type="button" size="sm" variant="ghost" data-testid="large-task-dismiss" onClick={onDismiss}>
          {intl.formatMessage({ id: "chat.largeTask.dismiss" })}
        </Button>
      </div>
    </div>
  );
}
