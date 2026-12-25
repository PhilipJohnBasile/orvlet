// Cursor local runtime "Edit from here" checkpoint tracking and rewind helper
// (specs/cursor-local-agent-row3109.md, WS-2F). Keeps checkpoint state bounded and returns
// structured fallback reasons whenever the installed CLI does not implement native rewind.
import type {
  ExternalAgentRollbackTarget,
  ExternalAgentSessionBranch,
} from "@orvlet/contracts";
import { asRecord, type AcpAgentCapabilities } from "./acp-wire.js";
import { JsonRpcResponseError, type JsonRpcPeer } from "./json-rpc-peer.js";

const MAX_RECORDED_CHECKPOINTS = 256;

export interface CursorRecordedCheckpoint {
  readonly turnIndex: number;
  readonly checkpointId?: string;
  readonly runId?: string;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function extractCheckpointFromRecord(record: Record<string, unknown>): {
  checkpointId?: string;
  runId?: string;
} {
  const meta = asRecord(record._meta);
  const cursorMeta = asRecord(meta.cursor);
  const checkpointId =
    nonEmptyString(record.checkpointId) ??
    nonEmptyString(meta.checkpointId) ??
    nonEmptyString(cursorMeta.checkpointId);
  const runId =
    nonEmptyString(record.runId) ??
    nonEmptyString(meta.runId) ??
    nonEmptyString(cursorMeta.runId);
  return {
    ...(checkpointId ? { checkpointId } : {}),
    ...(runId ? { runId } : {}),
  };
}

export class CursorTurnCheckpointTracker {
  private readonly checkpoints: CursorRecordedCheckpoint[] = [];
  private pendingCheckpointId: string | undefined;
  private pendingRunId: string | undefined;

  reset(): void {
    this.checkpoints.length = 0;
    this.pendingCheckpointId = undefined;
    this.pendingRunId = undefined;
  }

  recordUpdate(update: Record<string, unknown>): void {
    const extracted = extractCheckpointFromRecord(update);
    if (extracted.checkpointId) this.pendingCheckpointId = extracted.checkpointId;
    if (extracted.runId) this.pendingRunId = extracted.runId;
  }

  recordTurnComplete(result: unknown): void {
    const extracted = extractCheckpointFromRecord(asRecord(result));
    const checkpointId = extracted.checkpointId ?? this.pendingCheckpointId;
    const runId = extracted.runId ?? this.pendingRunId;
    this.pendingCheckpointId = undefined;
    this.pendingRunId = undefined;
    if (this.checkpoints.length >= MAX_RECORDED_CHECKPOINTS) this.checkpoints.shift();
    this.checkpoints.push({
      turnIndex: this.checkpoints.length + 1,
      ...(checkpointId ? { checkpointId } : {}),
      ...(runId ? { runId } : {}),
    });
  }

  list(): readonly CursorRecordedCheckpoint[] {
    return this.checkpoints;
  }

  resolveTarget(target?: ExternalAgentRollbackTarget): {
    checkpointId?: string;
    runId?: string;
    keptTurnCount?: number;
  } {
    if (target?.checkpointId) {
      const matched = this.checkpoints.find((entry) => entry.checkpointId === target.checkpointId);
      return {
        checkpointId: target.checkpointId,
        ...(matched?.runId ? { runId: matched.runId } : {}),
      };
    }
    if (target?.keptMessageCount !== undefined && Number.isFinite(target.keptMessageCount)) {
      const keptTurns = Math.max(0, Math.floor(target.keptMessageCount / 2));
      const anchor = keptTurns > 0 ? this.checkpoints[keptTurns - 1] : undefined;
      return {
        keptTurnCount: keptTurns,
        ...(anchor?.checkpointId ? { checkpointId: anchor.checkpointId } : {}),
        ...(anchor?.runId ? { runId: anchor.runId } : {}),
      };
    }
    return {};
  }

  truncateAfter(target?: ExternalAgentRollbackTarget): void {
    if (target?.checkpointId) {
      const index = this.checkpoints.findIndex((entry) => entry.checkpointId === target.checkpointId);
      if (index >= 0) {
        this.checkpoints.length = index + 1;
        return;
      }
    }
    if (target?.keptMessageCount !== undefined && Number.isFinite(target.keptMessageCount)) {
      const keptTurns = Math.max(0, Math.floor(target.keptMessageCount / 2));
      this.checkpoints.length = Math.min(this.checkpoints.length, keptTurns);
    }
  }
}

export async function executeCursorRewind(input: {
  peer: JsonRpcPeer;
  sessionId: string;
  capabilities: AcpAgentCapabilities | undefined;
  tracker: CursorTurnCheckpointTracker;
  target?: ExternalAgentRollbackTarget;
  title: string;
  hasActivePrompt: boolean;
  timeoutMs: number;
}): Promise<ExternalAgentSessionBranch> {
  const { peer, sessionId, capabilities, tracker, target, title, hasActivePrompt, timeoutMs } = input;
  if (hasActivePrompt) {
    return {
      native: false,
      reasonCode: "turn_active",
      message: `${title} cannot rewind while a turn is still running.`,
    };
  }
  if (!sessionId || !capabilities?.canRewindSession) {
    return {
      native: false,
      reasonCode: "rewind_unsupported",
      message: `${title} does not support native rewind in this local runtime version; it starts a fresh session.`,
    };
  }
  const resolved = tracker.resolveTarget(target);
  const params: Record<string, unknown> = {
    sessionId,
    ...(resolved.checkpointId ? { checkpointId: resolved.checkpointId } : {}),
    ...(resolved.runId ? { runId: resolved.runId } : {}),
    ...(target?.keptMessageCount !== undefined ? { keptMessageCount: target.keptMessageCount } : {}),
    ...(target?.targetMessageId ? { targetMessageId: target.targetMessageId } : {}),
  };
  try {
    const result = asRecord(await peer.request("session/rewind", params, { timeoutMs }));
    if (result.supported === false) {
      return {
        native: false,
        reasonCode: "rewind_unsupported",
        message: `${title} does not support native rewind in this local runtime version; it starts a fresh session.`,
      };
    }
    const rewoundSessionId = nonEmptyString(result.sessionId) ?? sessionId;
    tracker.truncateAfter(target);
    return {
      native: true,
      acpSessionId: rewoundSessionId,
      message: `${title} rewound its local session.`,
    };
  } catch (error) {
    if (error instanceof JsonRpcResponseError) {
      if (error.code === -32601) {
        return {
          native: false,
          reasonCode: "rewind_unsupported",
          message: `${title} does not support native rewind in this local runtime version; it starts a fresh session.`,
        };
      }
      if (
        error.code === -32602 ||
        /checkpoint.*not\s+found|unknown\s+checkpoint|invalid\s+checkpoint/iu.test(error.message)
      ) {
        return {
          native: false,
          reasonCode: "checkpoint_not_found",
          message: `${title} could not find the requested rewind checkpoint; it starts a fresh session.`,
        };
      }
      return {
        native: false,
        reasonCode: "protocol_error",
        message: `${title} could not rewind its session (${error.message}); it starts a fresh session.`,
      };
    }
    return {
      native: false,
      reasonCode: "protocol_error",
      message: `${title} could not rewind its session; it starts a fresh session.`,
    };
  }
}
