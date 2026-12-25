import { useOrvletIntl } from "@/i18n/IntlProvider.js";

/**
 * A line of info at the top of the tool card: a light label plus the source name (document source name, run id, ...), which can be lightly annotated.
 * `marker` renders `data-workflow-card-<marker>="true"`, and tests and styles target it; `flag` renders
 * `data-workflow-card-<marker>-<flag>="true"`, indicating that this line is further qualified.
 */
export function WorkflowCardMetaLine({
  marker,
  label,
  value,
  title,
  note,
  flag,
}: {
  marker: string;
  label: string;
  value: string;
  title?: string;
  note?: string;
  flag?: string;
}) {
  return (
    <p
      className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-ui-sm"
      {...{ [`data-workflow-card-${marker}`]: "true" }}
      {...(flag === undefined ? {} : { [`data-workflow-card-${marker}-${flag}`]: "true" })}
    >
      <span className="shrink-0 text-foreground-subtlest">{label}</span>
      <span className="min-w-0 truncate font-mono text-foreground-subtle" title={title ?? value}>
        {value}
      </span>
      {note === undefined ? null : (
        <span className="shrink-0 text-foreground-subtlest">· {note}</span>
      )}
    </p>
  );
}

/**
 * Modified in the card lineage:
 * "Adjusted run X" — which card is to be changed? run. `runId` from
 * AmendWorkflow to read (`run_id`),
 * the same reading rule as the confirmation window; CreateWorkflow Without it, the cardboard does not have this line.
 *
 * `scriptInherited`: This amendment missed the script, along the front drive Keeping the predecessor's script"),
 * One thought on "The script is not changed" — there is no script on the
 * card that can be overlapped, and the lack of script is the purpose of
 * this call.
 */
export function WorkflowAmendsLine({
  runId,
  scriptInherited = false,
}: {
  runId: string;
  scriptInherited?: boolean;
}) {
  const { intl } = useOrvletIntl();
  return (
    <WorkflowCardMetaLine
      marker="amends"
      label={intl.formatMessage({ id: "chat.toolCall.workflow.amend.amends" })}
      value={runId}
      {...(scriptInherited
        ? {
            note: intl.formatMessage({ id: "chat.toolCall.workflow.amend.scriptUnchanged" }),
            flag: "script-inherited",
          }
        : {})}
    />
  );
}
