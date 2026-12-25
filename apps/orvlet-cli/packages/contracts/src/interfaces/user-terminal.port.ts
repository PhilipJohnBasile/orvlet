// UserTerminalRead (specs/interactive-terminals.md, "Reading the user's terminal"). The protocol
// host implements this port per session by asking the owning Host, which answers only for the user's
// integrated terminals started inside this runtime's own workspace.

export interface UserTerminalPortSummary {
  terminalId: string;
  cwd: string;
  lastUsedAt: string;
}

export interface UserTerminalPortResponse {
  terminals: UserTerminalPortSummary[];
  /** The terminal that was read; absent when the project has no open terminal. */
  terminalId?: string;
  lines: string[];
  truncated: boolean;
}

/** Thrown when the Host cannot share its terminals, so the tool can say so instead of failing. */
export class UserTerminalUnavailableError extends Error {
  constructor(message = "Reading the user's terminal is not available on this Orvlet host.") {
    super(message);
    this.name = "UserTerminalUnavailableError";
  }
}

export interface UserTerminalPort {
  read(input: {
    sessionId: string;
    terminalId?: string;
    maxLines: number;
    abortSignal?: AbortSignal;
  }): Promise<UserTerminalPortResponse>;
}
