// Translates the ACP client's transport errors into the user-facing ExternalAgentError messages
// (specs/external-agents.md, "Errors"). A pure function over the process state so the connection
// class stays readable.
import { ExternalAgentError } from "./errors.js";
import type { ExternalAgentTransport } from "./agent-process.js";
import { JsonRpcClosedError, JsonRpcResponseError, JsonRpcTimeoutError } from "./json-rpc-peer.js";

const AUTH_REQUIRED_CODE = -32000;

export async function translateAgentError(input: {
  error: unknown;
  method: string;
  title: string;
  installHint: string;
  process: ExternalAgentTransport;
  closed: boolean;
}): Promise<ExternalAgentError> {
  const { error, method, title } = input;
  if (error instanceof ExternalAgentError) return error;
  if (error instanceof JsonRpcClosedError) {
    const exit = input.process.exit ?? (input.closed ? undefined : await waitBriefly(input.process.waitForExit()));
    if (exit && input.process.isCommandNotFound(exit)) {
      return new ExternalAgentError(
        "not_installed",
        `${title} is not installed on this computer. ${input.installHint}`,
      );
    }
    if (input.closed && !exit) return new ExternalAgentError("crashed", `${title} was stopped.`);
    const status = exit
      ? exit.code !== null
        ? `exit code ${exit.code}`
        : exit.signal
          ? `signal ${exit.signal}`
          : exit.spawnErrorCode
            ? `could not start: ${exit.spawnErrorCode}`
            : "no exit code"
      : "connection closed";
    const tail = input.process.stderrTail();
    return new ExternalAgentError(
      "crashed",
      `${title} stopped unexpectedly (${status}).${tail ? ` Its last output: ${tail}` : ""}`,
    );
  }
  if (error instanceof JsonRpcTimeoutError) {
    return new ExternalAgentError(
      "timeout",
      method === "initialize"
        ? `${title} did not answer. It may not support the Agent Client Protocol.`
        : `${title} did not answer ${method}.`,
    );
  }
  if (error instanceof JsonRpcResponseError) {
    if (error.code === AUTH_REQUIRED_CODE || /auth|\blog ?in\b|\bsign ?in\b/iu.test(error.message)) {
      return new ExternalAgentError(
        "auth_required",
        `${title} needs you to sign in. Sign in with its own command line tool, then try again. Orvlet does not sign in for other agents. (${error.message})`,
      );
    }
    return new ExternalAgentError("agent_error", `${title}: ${error.message}`);
  }
  return new ExternalAgentError(
    "agent_error",
    `${title}: ${error instanceof Error ? error.message : String(error)}`,
  );
}

async function waitBriefly<T>(promise: Promise<T>, ms = 500): Promise<T | undefined> {
  const timeout = new Promise<undefined>((resolve) => {
    const handle = setTimeout(() => resolve(undefined), ms);
    handle.unref?.();
  });
  return Promise.race([promise, timeout]);
}
