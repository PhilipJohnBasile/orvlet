// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0

/** An ACP error from the agent or the SDK, with its JSON-RPC code and the agent's `data`, if any. */
export class OrvletAcpError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "OrvletAcpError";
  }

  /** `data.terminalReason` of a failed run (specs/sdk-host-control.md, row 1785), when the agent sent one. */
  get terminalReason(): TerminalReason | undefined {
    const reason = (this.data as { terminalReason?: unknown } | undefined)?.terminalReason;
    return typeof reason === "string" && (TERMINAL_REASONS as readonly string[]).includes(reason) ? (reason as TerminalReason) : undefined;
  }

  /** `data.reason` of a refusal, for example `shutting_down` or `stale_turn`. */
  get reason(): string | undefined {
    const reason = (this.data as { reason?: unknown } | undefined)?.reason;
    return typeof reason === "string" ? reason : undefined;
  }
}

/** Why a run ended; a closed set (specs/sdk-host-control.md, row 1785). */
export const TERMINAL_REASONS = [
  "completed",
  "interrupted",
  "max_turns",
  "budget_exhausted",
  "api_error",
  "malformed_tool_use",
  "structured_output_retries_exhausted",
  "setup_failure",
] as const;
export type TerminalReason = (typeof TERMINAL_REASONS)[number];

/**
 * The server does not offer a method (an older or newer server), or the connection did not opt in to
 * an experimental one. Raised instead of a generic failure, and instead of sending the request when
 * the server's `initialize` answer already shows the method is missing (specs/client-protocol-extensions.md).
 */
export class OrvletUnsupportedMethodError extends OrvletAcpError {
  constructor(
    readonly method: string,
    reason: "unsupported_method" | "experimental_opt_in_required" | "server_too_old",
    message?: string,
  ) {
    super(-32601, message ?? `The server does not support ${method} (${reason}).`, { reason, method });
    this.name = "OrvletUnsupportedMethodError";
  }
}
