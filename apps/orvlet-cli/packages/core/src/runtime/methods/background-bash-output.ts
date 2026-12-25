import type { BackgroundBashOutputResult } from "@orvlet/shared";
import type { AgentRuntimeInternal } from "../internal.js";

/** Execute records when starting sessionId; confirms that the ancestor runtime cannot read any other session's workId. */
export async function readBackgroundBashOutput(
  this: AgentRuntimeInternal,
  workId: string,
  sessionId = this.sessionId as string,
): Promise<BackgroundBashOutputResult> {
  if (!this.executionPort?.readBackgroundBashOutput) return { kind: "unsupported", workId };
  return this.executionPort.readBackgroundBashOutput(workId, sessionId);
}
