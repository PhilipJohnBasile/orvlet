// "Terminal output and tool results" of the selected trajectory point (row 3408): the point's tool calls
// from the conversation's tool-call rows, masked like the tool card and bounded (trajectoryStepOutput.ts).
import type { ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import type { LoadState } from "@/v4/checkpointTreeModel.js";
import type { TrajectoryPoint } from "@/v4/trajectoryRetry.js";
import { stepToolOutputs } from "@/v4/trajectoryStepOutput.js";

const STATUS_LABEL: Record<ToolCallRow["status"], string> = {
  inputStreaming: "preparing",
  pendingApproval: "waiting for approval",
  running: "running",
  success: "done",
  error: "failed",
  cancelled: "cancelled",
};

export function TrajectoryStepOutput({ rows, point }: { rows: LoadState<ToolCallRow[]>; point: TrajectoryPoint }) {
  return (
    <div className="flex flex-col gap-1.5" data-testid="trajectory-step-output">
      <h3 className="text-ui-base text-foreground">Terminal output and tool results</h3>
      {rows.status === "loading" || rows.status === "idle" ? (
        <p className="text-ui-sm text-foreground-subtle" role="status">Reading the tool calls…</p>
      ) : rows.status === "error" ? (
        <p className="text-ui-sm text-destructive" role="alert">Could not read the tool calls: {rows.message}</p>
      ) : (
        <StepCalls rows={rows.value} point={point} />
      )}
    </div>
  );
}

function StepCalls({ rows, point }: { rows: ToolCallRow[]; point: TrajectoryPoint }) {
  const { calls, moreCalls } = stepToolOutputs(rows, point);
  if (calls.length === 0) return <p className="text-ui-sm text-foreground-subtle">No tool call is recorded for this step.</p>;
  return (
    <ul className="flex flex-col gap-1.5">
      {calls.map((call) => (
        <li key={call.toolCallId} className="rounded-md border border-border" data-trajectory-tool={call.toolName}>
          <p className="px-2 py-1 text-ui-sm text-foreground">
            {call.toolName} <span className="text-foreground-subtle">· {STATUS_LABEL[call.status]}</span>
            {call.summary ? <span className="block truncate font-mono text-ui-sm text-foreground-subtle">{call.summary}</span> : null}
          </p>
          {call.tooLong ? (
            <p className="border-t border-border px-2 py-1 text-ui-sm text-foreground-subtle">
              The result is too long to show here ({call.omittedChars.toLocaleString("en-US")} characters); open the tool card in the conversation.
            </p>
          ) : call.text ? (
            <pre
              className={`max-h-48 overflow-auto whitespace-pre-wrap border-t border-border px-2 py-1 font-mono text-ui-sm ${call.isError ? "text-destructive" : "text-foreground"}`}
              data-testid="trajectory-tool-output"
            >
              {call.text}
            </pre>
          ) : null}
          {call.omittedChars > 0 && !call.tooLong ? (
            <p className="px-2 pb-1 text-ui-sm text-foreground-subtle">{call.omittedChars.toLocaleString("en-US")} more characters not shown.</p>
          ) : null}
          {call.truncatedInLog ? <p className="px-2 pb-1 text-ui-sm text-foreground-subtle">The task log kept only part of this result.</p> : null}
        </li>
      ))}
      {moreCalls > 0 ? <li className="text-ui-sm text-foreground-subtle">{moreCalls} more tool calls not shown.</li> : null}
    </ul>
  );
}
