import { Save } from "lucide-react";
import { useMemo } from "react";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { ToolSnapshotFieldNotice } from "@/ToolCallBlocks/ToolSnapshotFieldNotice.js";
import { ToolLayout } from "../ToolLayout.js";
import type { ToolCallBlockRenderContext } from "../shared.js";

const SAVE_WORKFLOW_TOOL_ICON = <Save className="size-4 shrink-0 text-foreground-subtle" />;

/**
 * Overwrite badge variant: the same as the CreateWorkflow result card's
 * compiled small badge — rounded-xs + compact label; only the wording
 * changes to warning. Using warning rather than destructive is intentional:
 * The file is being **replaced**, not removed, so destructive would be an exaggeration; and overwrite is a factual state,
 * not something DESIGN.md forbids as "word color making the blocks noisy."
 */
const OVERWRITE_BADGE_CLASSNAME =
  "shrink-0 rounded-xs border border-warning/40 px-1.5 py-0.5 text-ui-sm font-medium leading-none text-warning";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Declaration of the `args` input of SaveWorkflow. */
export interface WorkflowArgDeclaration {
  name: string;
  type: string | undefined;
  description: string | undefined;
  required: boolean;
  /** Is `default` present? — `default: false` must be distinguished from "no default value". */
  hasDefault: boolean;
  defaultValue: unknown;
}

/**
 * SaveWorkflow normalized arguments (reusable workflows spec, "SaveWorkflow input shape"):
 * `{name, description, whenToUse?, args?, script, path, overwrite, scope}`.
 *
 * `path` / `overwrite` / `scope` are facts computed by the analysis phase,
 * not stated by the model — the window shows "what is actually going to
 * happen"; the gate displays no payload, the entry is the entire content.
 */
interface SaveWorkflowInput {
  name: string | undefined;
  description: string | undefined;
  whenToUse: string | undefined;
  path: string | undefined;
  scope: string | undefined;
  /** The fact that another file with the same name is being overwritten (computed by the analysis phase, carried on the input channel, derived from path / overwrite). */
  shadowing: "hides_global" | "hidden_by_project" | undefined;
  overwrite: boolean;
  script: string | undefined;
  args: WorkflowArgDeclaration[];
}

function readArgDeclarations(value: unknown): WorkflowArgDeclaration[] {
  if (!isPlainRecord(value)) {
    return [];
  }

  const declarations: WorkflowArgDeclaration[] = [];
  for (const [name, declaration] of Object.entries(value)) {
    if (!isPlainRecord(declaration)) {
      continue;
    }
    declarations.push({
      name,
      type: readTrimmedString(declaration.type),
      description: readTrimmedString(declaration.description),
      required: declaration.required === true,
      hasDefault: "default" in declaration,
      defaultValue: declaration.default,
    });
  }
  return declarations;
}

export function readSaveWorkflowInput(input: unknown): SaveWorkflowInput {
  const record = isPlainRecord(input) ? input : {};

  return {
    name: readTrimmedString(record.name),
    description: readTrimmedString(record.description),
    whenToUse: readTrimmedString(record.whenToUse),
    path: readTrimmedString(record.path),
    scope: readTrimmedString(record.scope),
    shadowing:
      record.shadowing === "hides_global" || record.shadowing === "hidden_by_project"
        ? record.shadowing
        : undefined,
    // Only overwrite when obviously true: the field is absent and cannot say "there's already a document there,"
    // This is not meant to be confirmed by the user.
    overwrite: record.overwrite === true,
    script:
      typeof record.script === "string" && record.script.length > 0 ? record.script : undefined,
    args: readArgDeclarations(record.args),
  };
}

export function SaveWorkflowOverwriteBadge({ label }: { label: string }) {
  return (
    <span className={OVERWRITE_BADGE_CLASSNAME} data-workflow-overwrite-badge="true">
      {label}
    </span>
  );
}

/**
 * The overall-affected area / overwrite line: the same family as the
 * overwrite label (a single badge), only the wording color changed to
 * foreground-subtle — it is just an action field description, not a
 * warning state, not warning / destructive.
 */
const SCOPE_BADGE_CLASSNAME =
  "shrink-0 rounded-xs border border-border px-1.5 py-0.5 text-ui-sm font-medium leading-none text-foreground-subtle";

function SaveWorkflowScopeBadge({ label }: { label: string }) {
  return (
    <span className={SCOPE_BADGE_CLASSNAME} data-workflow-scope-badge="global">
      {label}
    </span>
  );
}

/**
 * The SaveWorkflow chat card: intentionally compact — name, overwrite and description.
 *
 * The full content (details, args declaration tab, script) goes to the confirmation window: that is where the user makes the decision, and this card is the
 * record left after the decision.
 */
export function SaveWorkflowToolCallBlock(context: ToolCallBlockRenderContext) {
  const { intl } = useOrvletIntl();
  const { toolCall } = context.toolCallNode;

  const saved = useMemo(() => readSaveWorkflowInput(toolCall.input), [toolCall.input]);

  const kindLabel = intl.formatMessage({
    id: context.isRunning
      ? "chat.toolCall.workflow.save.saving"
      : "chat.toolCall.workflow.save.saved",
  });
  const fallbackName = intl.formatMessage({ id: "chat.toolCall.workflow.fallbackName" });
  const overwriteLabel = intl.formatMessage({ id: "chat.toolCall.workflow.save.overwrite" });
  const pathLabel = intl.formatMessage({ id: "chat.permission.workflow.save.path" });
  const whenToUseLabel = intl.formatMessage({ id: "chat.permission.workflow.save.whenToUse" });
  const isGlobalScope = saved.scope === "global";
  const isProjectScope = saved.scope === "project";
  const scopeLabel = intl.formatMessage({ id: "chat.toolCall.workflow.save.scope.label" });
  const globalBadgeLabel = intl.formatMessage({ id: "chat.toolCall.workflow.scope.global" });
  const scopeValue = isGlobalScope
    ? intl.formatMessage({ id: "chat.toolCall.workflow.save.scope.global" })
    : isProjectScope
      ? intl.formatMessage({ id: "chat.toolCall.workflow.save.scope.project" })
      : null;
  const shadowingLabel =
    saved.shadowing === "hides_global"
      ? intl.formatMessage({ id: "chat.toolCall.workflow.save.scope.hidesGlobal" })
      : saved.shadowing === "hidden_by_project"
        ? intl.formatMessage({ id: "chat.toolCall.workflow.save.scope.hiddenByProject" })
        : null;

  const primaryText = useMemo(
    () => (
      <span className="truncate font-mono text-foreground-subtlest">
        {saved.name ?? fallbackName}
      </span>
    ),
    [fallbackName, saved.name],
  );

  const kindDetail = useMemo(
    () =>
      // Render badges for overwrite status and global scope when applicable.
      saved.overwrite || isGlobalScope ? (
        <span className="flex items-center gap-1">
          {saved.overwrite ? <SaveWorkflowOverwriteBadge label={overwriteLabel} /> : null}
          {isGlobalScope ? <SaveWorkflowScopeBadge label={globalBadgeLabel} /> : null}
        </span>
      ) : null,
    [globalBadgeLabel, isGlobalScope, overwriteLabel, saved.overwrite],
  );

  const renderContent = useMemo(
    () => () => (
      <div className="mb-2 space-y-1.5">
        {saved.description === undefined ? null : (
          // Only the name remains + the overwrite badge.
          <p className="min-w-0 whitespace-pre-wrap break-words text-ui-base leading-5 text-foreground-subtle">
            {saved.description}
          </p>
        )}
        {scopeValue === null ? null : (
          // The action field sits above the drop point.
          <p className="flex min-w-0 items-baseline gap-2 text-ui-sm">
            <span className="shrink-0 text-foreground-subtlest">{scopeLabel}</span>
            <span className="min-w-0 text-foreground-subtle">{scopeValue}</span>
          </p>
        )}
        {shadowingLabel === null ? null : (
          <p className="min-w-0 whitespace-pre-wrap break-words text-ui-sm text-foreground-subtle">
            {shadowingLabel}
          </p>
        )}
        {saved.path === undefined ? null : (
          <p className="flex min-w-0 items-baseline gap-2 text-ui-sm">
            <span className="shrink-0 text-foreground-subtlest">{pathLabel}</span>
            <span className="min-w-0 truncate font-mono text-foreground-subtle" title={saved.path}>
              {saved.path}
            </span>
          </p>
        )}
        {saved.whenToUse === undefined ? null : (
          <p className="flex min-w-0 items-baseline gap-2 text-ui-sm">
            <span className="shrink-0 text-foreground-subtlest">{whenToUseLabel}</span>
            <span className="min-w-0 whitespace-pre-wrap break-words text-foreground-subtle">
              {saved.whenToUse}
            </span>
          </p>
        )}
      </div>
    ),
    [
      pathLabel,
      saved.description,
      saved.path,
      saved.whenToUse,
      scopeLabel,
      scopeValue,
      shadowingLabel,
      whenToUseLabel,
    ],
  );

  return (
    <>
      <ToolLayout
        toolId={toolCall.toolId}
        icon={SAVE_WORKFLOW_TOOL_ICON}
        showIcon={context.showIcon !== false}
        canToggle={context.canToggle ?? true}
        forceOpen={context.forceOpen ?? false}
        kindLabel={context.kindLabelOverride ?? kindLabel}
        kindDetail={kindDetail}
        sourceLabel={context.sourceLabel}
        primaryText={primaryText}
        // Not setting secondaryText: the name is only the name (+ overwrite
        // badge); explanation / drop point / whenToUse are all pushed to the
        // card — "a line of record after the decision"; the shorter, the
        // more readable.
        statusLabel={context.statusLabel}
        statusTooltip={context.errorText}
        showFailureStatus={toolCall.status === "failed"}
        isRunning={context.isRunning}
        title={saved.description ?? toolCall.title}
        renderContent={renderContent}
      />
      <ToolSnapshotFieldNotice
        refs={toolCall.snapshotRefs ?? []}
        onLoadFullToolCallFields={
          context.onLoadFullToolCallFields
            ? () => context.onLoadFullToolCallFields?.(toolCall.toolId)
            : undefined
        }
      />
    </>
  );
}
