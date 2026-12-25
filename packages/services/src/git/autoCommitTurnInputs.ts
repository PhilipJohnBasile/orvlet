// Types of the automatic-commit turn-start records taken when this Host submits an input
// (specs/auto-commit.md, "Recording before the agent can act").
export interface StartRecord {
  /** "submitted": taken before this Host sent the input; "observed": taken when the turn was seen. */
  source: "submitted" | "observed";
  at: number;
  resolved: boolean;
  /** The input was sent before the recording finished. */
  late: boolean;
  snapshot: Promise<{ tree: string; scope: string; head: string | null } | null>;
}

/** The project, and the session when it exists (absent for a session the command creates). */
export interface TurnInputTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  sessionId?: string;
}

export interface TurnInputDetails {
  requestedDelivery?: "startNow" | "queue" | "guide";
  /** The input answers a question of the running turn. */
  questionAnswer?: boolean;
}

/** Settled once with the agent's answer to the submitted command. */
export interface TurnInputHandle {
  /** Resolves once the start tree is recorded (never rejects). */
  recorded: Promise<void>;
  settle(outcome: {
    accepted: boolean;
    delivery?: "startNow" | "queue" | "guide";
    sessionId?: string;
    /** The caller sent the input without waiting for `recorded` (its bound passed). */
    sentBeforeRecorded?: boolean;
  }): void;
}
