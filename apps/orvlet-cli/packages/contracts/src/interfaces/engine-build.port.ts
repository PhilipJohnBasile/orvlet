// EngineBuild (specs/agent-built-inference-engines.md). The protocol host implements this port per
// session by asking the owning Host, which answers only for this runtime's own workspace.

export type EngineBuildPortRequest =
  | { action: "status"; runId?: string }
  | {
      action: "propose_candidate";
      runId: string;
      proposal: {
        rationale: string;
        profile: Record<string, unknown>;
        techniques: string[];
        rejectedAlternatives: string[];
        parentCandidateId?: string;
      };
    }
  | { action: "evaluate"; runId: string; candidateId: string };

/** Thrown when the Host does not offer engine builds, so the tool can say so instead of failing. */
export class EngineBuildUnavailableError extends Error {
  constructor(message = "Engine builds are not available on this Orvlet host.") {
    super(message);
    this.name = "EngineBuildUnavailableError";
  }
}

export interface EngineBuildPort {
  /** Returns the Host's model-facing text. Aborting an `evaluate` cancels the running attempt. */
  request(input: { sessionId: string; agentName: string; request: EngineBuildPortRequest; abortSignal?: AbortSignal }): Promise<string>;
}
