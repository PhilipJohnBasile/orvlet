// Collapsible read-only child list for external-reported subagents, task tools, native child
// sessions, and batches (specs/external-agents.md, "Provider-reported child tasks (row 3103)").
// Renders strictly read-only on the parent timeline: no child session opener, reply input, fork,
// or edit controls; incomplete and unreported fields are labelled explicitly rather than guessed.
import { memo, useMemo, useState } from "react";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ChevronRightIcon,
  GitForkIcon,
  Loader2Icon,
  XCircleIcon,
} from "lucide-react";
import { TID_V4_ROW, testId } from "@orvlet/shared";
import {
  EXTERNAL_AGENT_CHILD_TOOL_NAME,
  isExternalAgentChildRecordInput,
  MAX_EXTERNAL_AGENT_CHILD_STEPS,
  parseExternalAgentChildRecord,
  type ExternalAgentChildRecord,
  type ExternalAgentChildRecordStatus,
  type ExternalAgentChildStepStatus,
} from "@orvlet/shared/external-agent-children";
import type { ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import { cn } from "@/components/lib/utils.js";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

export function isExternalChildToolRow(row: ToolCallRow): boolean {
  return row.toolName === EXTERNAL_AGENT_CHILD_TOOL_NAME || isExternalAgentChildRecordInput(row.input);
}

function ChildStatusIcon({ status }: { status: ExternalAgentChildRecordStatus }) {
  switch (status) {
    case "pending":
    case "running":
      return <Loader2Icon aria-hidden className="size-3.5 shrink-0 animate-spin text-foreground-subtle" />;
    case "completed":
      return <CheckCircle2Icon aria-hidden className="size-3.5 shrink-0 text-foreground-subtle" />;
    case "incomplete":
      return <AlertTriangleIcon aria-hidden className="size-3.5 shrink-0 text-foreground-subtle" />;
    case "failed":
    case "cancelled":
      return <XCircleIcon aria-hidden className="size-3.5 shrink-0 text-destructive" />;
  }
}

function stepStatusKey(status: ExternalAgentChildStepStatus): string {
  switch (status) {
    case "pending":
      return "externalAgents.children.status.pending";
    case "running":
      return "externalAgents.children.status.running";
    case "completed":
      return "externalAgents.children.status.completed";
    case "failed":
      return "externalAgents.children.status.failed";
    case "incomplete":
      return "externalAgents.children.status.incomplete";
  }
}

function ExternalChildItem({
  row,
  record,
  defaultOpen,
}: {
  row: ToolCallRow;
  record: ExternalAgentChildRecord | null;
  defaultOpen: boolean;
}) {
  const { intl } = useOrvletIntl();
  const [open, setOpen] = useState(defaultOpen);

  if (!record) {
    return (
      <div
        data-row-id={row.rowId}
        data-testid={testId(TID_V4_ROW, String(row.rowId))}
        data-external-child-status="incomplete"
        className="rounded-md border border-border bg-card px-3 py-2 text-ui-sm text-foreground-subtle"
      >
        <div className="flex items-center gap-2">
          <AlertTriangleIcon aria-hidden className="size-3.5 shrink-0 text-foreground-subtle" />
          <span data-testid="external-child-malformed-label">
            {intl.formatMessage({ id: "externalAgents.children.malformedRecord" })}
          </span>
        </div>
      </div>
    );
  }

  const roleText =
    record.role ?? intl.formatMessage({ id: "externalAgents.children.roleUnreported" });
  const statusLabel = intl.formatMessage({
    id: `externalAgents.children.status.${record.status}`,
  });
  const showDistinctSessionId =
    Boolean(record.nativeSessionId) && record.nativeSessionId !== record.rawChildId;

  let resultDisplay: string;
  if (record.status === "incomplete") {
    resultDisplay = intl.formatMessage(
      { id: "externalAgents.children.incompleteResult" },
      {
        reason:
          record.incompleteReason ??
          intl.formatMessage({ id: "externalAgents.children.incompleteDefault" }),
      },
    );
  } else if (record.status === "cancelled") {
    resultDisplay =
      record.result ?? intl.formatMessage({ id: "externalAgents.children.cancelledResult" });
  } else if (record.status === "pending" || record.status === "running") {
    resultDisplay = intl.formatMessage({ id: "externalAgents.children.waitingResult" });
  } else {
    resultDisplay =
      record.result ?? intl.formatMessage({ id: "externalAgents.children.notReported" });
  }

  return (
    <div
      data-row-id={row.rowId}
      data-testid={testId(TID_V4_ROW, String(row.rowId))}
      data-external-child-id={record.rawChildId}
      data-external-child-source={record.sourceKind}
      data-external-child-status={record.status}
      className="rounded-md border border-border bg-card text-ui-sm"
    >
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger asChild>
          <button
            type="button"
            data-testid="external-child-item-trigger"
            className="flex w-full min-w-0 items-center gap-2 px-3 py-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-input-border-focused)]"
          >
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "size-3.5 shrink-0 text-foreground-subtlest transition-transform",
                open ? "rotate-90" : "rotate-0",
              )}
            />
            <ChildStatusIcon status={record.status} />
            <span className="font-medium text-foreground" data-testid="external-child-role">
              {roleText}
            </span>
            {record.title && record.title !== record.role ? (
              <span className="min-w-0 flex-1 truncate text-foreground-subtle">{record.title}</span>
            ) : (
              <span className="flex-1" />
            )}
            {record.batchIndex !== undefined && record.batchSize !== undefined ? (
              <span className="shrink-0 rounded-sm border border-border px-1.5 py-0.5 text-ui-caption text-foreground-subtle">
                {intl.formatMessage(
                  { id: "externalAgents.children.batchPosition" },
                  { index: record.batchIndex + 1, total: record.batchSize },
                )}
              </span>
            ) : null}
            <span
              data-testid="external-child-provenance"
              className="shrink-0 text-ui-caption text-foreground-subtlest"
            >
              {record.provenance.agentTitle}
            </span>
            <span
              data-testid="external-child-status"
              className={cn(
                "shrink-0 rounded-sm border border-border px-1.5 py-0.5 text-ui-caption",
                record.status === "failed" ? "text-destructive" : "text-foreground-subtle",
              )}
            >
              {statusLabel}
            </span>
          </button>
        </CollapsibleTrigger>
        <CollapsibleContent data-testid="external-child-item-content">
          <div className="flex flex-col gap-2.5 border-t border-border px-3 py-2.5">
            <div className="flex flex-wrap items-center gap-2 text-ui-caption text-foreground-subtlest">
              <span>
                {intl.formatMessage(
                  { id: "externalAgents.children.childId" },
                  { id: record.rawChildId },
                )}
              </span>
              {showDistinctSessionId ? (
                <span>
                  {intl.formatMessage(
                    { id: "externalAgents.children.nativeSession" },
                    { id: record.nativeSessionId! },
                  )}
                </span>
              ) : null}
            </div>

            <div className="flex flex-col gap-0.5">
              <div className="text-ui-xs font-medium text-foreground-subtle">
                {intl.formatMessage({ id: "externalAgents.children.roleLabel" })}
              </div>
              <div className="text-ui-sm text-foreground">{roleText}</div>
            </div>

            <div className="flex flex-col gap-0.5">
              <div className="text-ui-xs font-medium text-foreground-subtle">
                {intl.formatMessage({ id: "externalAgents.children.promptLabel" })}
              </div>
              <div
                data-testid="external-child-prompt"
                className="whitespace-pre-wrap break-words text-ui-sm text-foreground"
              >
                {record.prompt ?? intl.formatMessage({ id: "externalAgents.children.notReported" })}
              </div>
            </div>

            <div className="flex flex-col gap-1">
              <div className="text-ui-xs font-medium text-foreground-subtle">
                {intl.formatMessage(
                  { id: "externalAgents.children.stepsLabel" },
                  { count: record.steps.length },
                )}
              </div>
              {record.steps.length === 0 ? (
                <div
                  data-testid="external-child-steps-empty"
                  className="text-ui-sm text-foreground-subtle"
                >
                  {intl.formatMessage({ id: "externalAgents.children.stepsEmpty" })}
                </div>
              ) : (
                <ol
                  data-testid="external-child-steps"
                  className="flex flex-col gap-1 pl-4 list-decimal text-ui-sm text-foreground"
                >
                  {record.steps.map((step) => (
                    <li key={step.id} className="min-w-0">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="break-words">{step.title}</span>
                        <span className="shrink-0 text-ui-caption text-foreground-subtlest">
                          {intl.formatMessage({ id: stepStatusKey(step.status) })}
                        </span>
                      </div>
                      {step.detail ? (
                        <div className="mt-0.5 whitespace-pre-wrap break-words text-ui-xs text-foreground-subtle">
                          {step.detail}
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ol>
              )}
              {record.stepsTruncated ? (
                <div className="text-ui-caption text-foreground-subtlest">
                  {intl.formatMessage(
                    { id: "externalAgents.children.stepsTruncated" },
                    { max: MAX_EXTERNAL_AGENT_CHILD_STEPS },
                  )}
                </div>
              ) : null}
            </div>

            <div className="flex flex-col gap-0.5">
              <div className="text-ui-xs font-medium text-foreground-subtle">
                {intl.formatMessage({ id: "externalAgents.children.resultLabel" })}
              </div>
              <div
                data-testid="external-child-result"
                className={cn(
                  "whitespace-pre-wrap break-words text-ui-sm",
                  record.status === "incomplete" || !record.result
                    ? "text-foreground-subtle"
                    : "text-foreground",
                )}
              >
                {resultDisplay}
              </div>
            </div>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}

export const ExternalChildListCard = memo(function ExternalChildListCard({
  rows,
}: {
  rows: readonly ToolCallRow[];
}) {
  const { intl } = useOrvletIntl();
  const [listOpen, setListOpen] = useState(true);

  const parsedEntries = useMemo(
    () =>
      rows.map((row) => ({
        row,
        record: parseExternalAgentChildRecord(row.input, row.output?.text, row.status),
      })),
    [rows],
  );

  if (parsedEntries.length === 0) return null;

  const agentTitles = [
    ...new Set(
      parsedEntries
        .map((entry) => entry.record?.provenance.agentTitle)
        .filter((value): value is string => Boolean(value)),
    ),
  ];
  const singleAgent = agentTitles.length === 1 ? agentTitles[0] : undefined;
  const count = parsedEntries.length;
  const listTitle = singleAgent
    ? intl.formatMessage(
        {
          id:
            count === 1
              ? "externalAgents.children.listTitleOne"
              : "externalAgents.children.listTitleMany",
        },
        { count, agent: singleAgent },
      )
    : intl.formatMessage(
        {
          id:
            count === 1
              ? "externalAgents.children.listTitleGenericOne"
              : "externalAgents.children.listTitleGenericMany",
        },
        { count },
      );

  const defaultChildOpen = count <= 6;

  return (
    <div
      data-testid="external-child-list"
      data-child-count={count}
      data-conversation-selectable="true"
      className="w-full min-w-0 rounded-lg border border-border bg-card text-ui-base"
    >
      <Collapsible open={listOpen} onOpenChange={setListOpen}>
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
          <CollapsibleTrigger asChild>
            <button
              type="button"
              data-testid="external-child-list-trigger"
              className="inline-flex min-w-0 items-center gap-2 text-left text-ui-sm font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-input-border-focused)]"
            >
              <ChevronRightIcon
                aria-hidden
                className={cn(
                  "size-4 shrink-0 text-foreground-subtlest transition-transform",
                  listOpen ? "rotate-90" : "rotate-0",
                )}
              />
              <GitForkIcon aria-hidden className="size-3.5 shrink-0 text-foreground-subtle" />
              <span className="truncate">{listTitle}</span>
            </button>
          </CollapsibleTrigger>
          <div className="flex items-center gap-2">
            <span
              data-testid="external-child-readonly-badge"
              className="rounded-sm border border-border px-1.5 py-0.5 text-ui-caption text-foreground-subtle"
            >
              {intl.formatMessage({ id: "externalAgents.children.readOnlyBadge" })}
            </span>
            <span className="text-ui-caption text-foreground-subtlest">
              {intl.formatMessage({ id: "externalAgents.children.parentOnlyHint" })}
            </span>
          </div>
        </div>
        <CollapsibleContent data-testid="external-child-list-content">
          <div className="flex flex-col gap-2 border-t border-border px-3 py-2.5">
            {parsedEntries.map(({ row, record }) => (
              <ExternalChildItem
                key={row.rowId}
                row={row}
                record={record}
                defaultOpen={defaultChildOpen}
              />
            ))}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
});
