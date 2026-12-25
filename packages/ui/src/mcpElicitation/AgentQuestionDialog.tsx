// Explicit ACP question presentation using the native AskUserQuestion dialog and existing owner.
import { useMemo, useState } from "react";
import type { OrvletElicitationRequest } from "@orvlet/shared";
import type { McpElicitationForm } from "@orvlet/shared/mcp-elicitation";
import { ElicitationDialog } from "@/ElicitationDialog.js";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { McpElicitationAnswer } from "./McpElicitationForm.js";

export function AgentQuestionDialog({ interactionId, form, responding, onRespond }: {
  interactionId: string;
  form: McpElicitationForm;
  responding: boolean;
  onRespond: (answer: McpElicitationAnswer) => void;
}) {
  const { intl } = useOrvletIntl();
  const [dismissed, setDismissed] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const awaitingReissue = form.recovery === "awaiting-reissue";
  const request = useMemo<OrvletElicitationRequest>(() => ({
    type: "elicitation_request", taskId: interactionId, traceId: interactionId,
    requestId: interactionId, message: form.message, options: [],
    questions: form.fields.map((field) => ({
      question: field.title, header: form.serverName,
      options: field.kind === "choice" || field.kind === "multiChoice"
        ? field.options.map((option) => ({ value: option.value, label: option.value,
            ...(option.label !== option.value ? { description: option.label } : {}) })) : [],
      ...(field.kind === "multiChoice" ? { multiSelect: true } : {}),
    })),
  }), [form, interactionId]);
  return (
    <>
      {dismissed ? <Button variant="outline" size="sm" data-testid="acp-elicitation-reopen" onClick={() => setDismissed(false)}>
        {intl.formatMessage({ id: "mcpElicitation.reopen" })}
      </Button> : null}
    <fieldset hidden={dismissed} disabled={responding || awaitingReissue} className="min-w-0" data-testid="acp-question-dialog">
      {awaitingReissue ? <p className="text-ui-sm text-foreground-subtle">Waiting for the agent to ask this question again.</p> : null}
      {invalid ? <p role="alert" className="text-ui-sm text-destructive">Answer every question before sending.</p> : null}
      <ElicitationDialog request={request} offeredAnswersOnly onDismiss={() => setDismissed(true)}
        onRespond={(_id, action, content) => {
          if (responding || awaitingReissue) return;
          if (action !== "accept") { onRespond({ action }); return; }
          const values = Object.fromEntries(form.fields.map((field, index) => [field.name, content?.[`answer_${index}`]]));
          // The owner performs the same validation before clearing pending persistence.
          const valid = form.fields.every((field) => field.kind === "text"
            ? typeof values[field.name] === "string" && String(values[field.name]).trim().length > 0
            : field.kind === "choice" ? field.options.some((option) => option.value === values[field.name])
              : field.kind === "multiChoice" && Array.isArray(values[field.name]) &&
                (values[field.name] as unknown[]).length > 0 &&
                (values[field.name] as unknown[]).every((value) => field.options.some((option) => option.value === value)));
          setInvalid(!valid);
          if (valid) onRespond({ action: "accept", content: values });
        }} />
    </fieldset>
    </>
  );
}
