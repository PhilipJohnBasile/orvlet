import { useOrvletIntl } from "@/i18n/IntlProvider.js";

/** A single TypeScript diagnostic (the CreateWorkflow and EvalWorkflowSnippet displays share the same shape). */
interface WorkflowDiagnosticEntry {
  line: number;
  column: number;
  code: number;
  message: string;
}

/**
 * Analyzers have their own ranges (starting at 9001).
 * It must not be written as "≥ 9000": TypeScript's own 18xxx (e.g. TS18048) is still TypeScript code; TypeScript's 9xxx are only
 * declaration-generated diagnostics, and the workflow compiler generates no declarations, so this range on the card belongs only to the analyzer.
 */
const ANALYZER_RULE_CODE_MIN = 9001;
const ANALYZER_RULE_CODE_MAX = 9099;

function isWorkflowAnalyzerRuleCode(code: number): boolean {
  return code >= ANALYZER_RULE_CODE_MIN && code <= ANALYZER_RULE_CODE_MAX;
}

/**
 * Wording: spell out what didn't happen, which **file** the question concerns, and the phrasing of the file name,
 * at the same position as the text given to the model in the tool result.
 * The card and the line hover tooltip read the same id; they do not duplicate each other.
 */
export function workflowFeedbackLedeMessageId(saved: boolean): string {
  return saved
    ? "chat.toolCall.workflow.feedback.lede.saved"
    : "chat.toolCall.workflow.feedback.lede";
}

/**
 * Compile feedback cards: the CreateWorkflow card and the
 * EvalWorkflowSnippet card share the same compile pipeline, the same diagnostics shape, and the same length limit—the two parts share one skeleton.
 *
 * Compilation is not failure: nothing runs, the feedback is returned to the model. So this card is a neutral boundary, presented as-is, with no need for destructive styling—
 * In this feature, red means only a failed run; a whole block of red text would turn the least noticeable events into the loudest thing on the page.
 * Diagnostics are not rendered in full when idle.
 */
export function WorkflowDiagnosticsSection({
  diagnostics,
  truncated,
  count,
  saved = false,
}: {
  diagnostics: readonly WorkflowDiagnosticEntry[];
  truncated?: boolean;
  /** the count; display with `errorCount` (the total before truncation) when provided, otherwise compute it from the lines. */
  count?: number;
  /** Snippets come from the saved workflow file: the file's own text, not the call's. */
  saved?: boolean;
}) {
  const { intl } = useOrvletIntl();
  if (diagnostics.length === 0) {
    return null;
  }

  const total = count ?? diagnostics.length;
  const countLabel = intl.formatMessage(
    {
      id:
        total === 1
          ? "chat.toolCall.workflow.feedback.countOne"
          : "chat.toolCall.workflow.feedback.count",
    },
    { count: total },
  );
  // The code is a string given to ICU: number parameters are localized ("9,003").
  const codeLabel = (code: number) =>
    isWorkflowAnalyzerRuleCode(code)
      ? intl.formatMessage({ id: "chat.toolCall.workflow.feedback.rule" }, { code: String(code) })
      : `TS${code}`;

  return (
    <div
      className="flex flex-col gap-1.5 rounded-xl border border-border bg-panel px-3 py-2"
      data-testid="workflow-compiler-feedback"
    >
      <div className="flex min-w-0 items-baseline justify-between gap-2 text-ui-xs font-medium text-foreground-subtle">
        <span className="min-w-0 truncate" data-testid="workflow-compiler-feedback-title">
          {intl.formatMessage({ id: "chat.toolCall.workflow.feedback" })}
        </span>
        <span
          className="shrink-0 font-normal tabular-nums"
          data-testid="workflow-compiler-feedback-count"
        >
          {countLabel}
        </span>
      </div>
      <p
        className="text-ui-sm text-foreground-subtle"
        data-testid="workflow-compiler-feedback-lede"
      >
        {intl.formatMessage({ id: workflowFeedbackLedeMessageId(saved) })}
      </p>
      {diagnostics.map((diagnostic, index) => (
        <div
          key={`${diagnostic.line}:${diagnostic.column}:${index}`}
          className="flex items-start gap-2 text-ui-base"
          data-testid="workflow-compiler-feedback-line"
        >
          <code className="shrink-0 rounded-sm bg-surface px-1.5 py-0.5 font-mono text-ui-xs text-foreground-subtle">
            L{diagnostic.line}:C{diagnostic.column}
          </code>
          <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-foreground">
            {diagnostic.message}
          </span>
          <code className="shrink-0 font-mono text-ui-xs text-foreground-subtlest">
            {codeLabel(diagnostic.code)}
          </code>
        </div>
      ))}
      {truncated ? (
        <p className="text-ui-xs text-foreground-subtle">
          {intl.formatMessage({ id: "chat.toolCall.workflow.truncated" })}
        </p>
      ) : null}
    </div>
  );
}
