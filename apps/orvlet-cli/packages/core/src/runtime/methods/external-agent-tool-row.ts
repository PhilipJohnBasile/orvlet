import { COMPLETED_TOOL_PART_METADATA_SCHEMA_VERSION } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { ExternalAgentToolOutcome } from "./external-agent-tool-mapping.js";
import type { ToolRow, ExternalAgentTimelineContext } from "./external-agent-timeline-types.js";

export async function persistExternalAgentToolRow(runtime: AgentRuntimeInternal, context: ExternalAgentTimelineContext, row: ToolRow, outcome: ExternalAgentToolOutcome): Promise<void> {
    const start = row.startedAt ?? Date.now();
    const end = Date.now();
    const metadata = {
      schemaVersion: COMPLETED_TOOL_PART_METADATA_SCHEMA_VERSION,
      ...(outcome.display ? { display: outcome.display } : {}),
    };
    await runtime.persistPart(
      {
        id: row.partId,
        sessionID: runtime.sessionId,
        messageID: row.messageId,
        type: "tool",
        callID: row.id,
        declarationIndex: row.declarationIndex,
        tool: row.toolName,
        state: outcome.success
          ? { status: "completed", input: row.input, output: outcome.output, title: row.toolName, metadata, time: { start, end } }
          : { status: "error", input: row.input, error: outcome.output, metadata, time: { start, end } },
      },
      context.traceContext,
    );
  }
