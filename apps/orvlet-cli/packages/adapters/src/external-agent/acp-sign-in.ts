// Drives an external agent's own sign-in (specs/external-agents.md, "Sign-in", row 3097). Starts the
// agent, lists its `authMethods`, runs one and reports success only after the agent confirms. Orvlet
// stores no credential and never invents an account; Cancel aborts the wait and stops the agent.
import { ExternalAgentError } from "./errors.js";
import type { JsonRpcPeer } from "./json-rpc-peer.js";
import type { AcpAgentCapabilities, AcpAuthMethod } from "./acp-wire.js";
import { buildAcpV135LogoutRequest } from "./acp-v135.js";

const SIGN_IN_TIMEOUT_MS = 10 * 60_000;
const SIGN_OUT_TIMEOUT_MS = 30_000;

/** `authenticate` for one of the agent's methods; resolves only after the agent confirms, rejects on Cancel. */
export async function requestAuthenticate(
  peer: JsonRpcPeer,
  title: string,
  methods: readonly AcpAuthMethod[],
  methodId: string,
  signal: AbortSignal,
): Promise<void> {
  if (!methods.some((method) => method.id === methodId)) {
    throw new ExternalAgentError("protocol", `${title} offers no sign-in method named ${methodId}.`);
  }
  const request = peer.request("authenticate", { methodId }, { timeoutMs: SIGN_IN_TIMEOUT_MS });
  const aborted = new Promise<never>((_, reject) => {
    const onAbort = () => reject(new ExternalAgentError("agent_error", "Sign-in was cancelled."));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  await Promise.race([request, aborted]);
}

/** ACP v1.35 `auth/logout` (or legacy `logout`), gated strictly on advertised logout capability and method support. */
export async function requestAuthLogout(
  peer: JsonRpcPeer,
  title: string,
  capabilities: Pick<AcpAgentCapabilities, "authMethods" | "canLogout" | "logoutMethod">,
  input: { methodId: string; revokeRemoteSession?: boolean },
  signal: AbortSignal,
): Promise<void> {
  if (!capabilities.canLogout) {
    throw new ExternalAgentError("protocol", `${title} has no sign-out Orvlet can call. Sign out with its own tool.`);
  }
  const method = capabilities.authMethods.find((candidate) => candidate.id === input.methodId);
  if (!method) {
    throw new ExternalAgentError("protocol", `${title} offers no sign-in method named ${input.methodId}.`);
  }
  if (method.supportsLogout === false) {
    throw new ExternalAgentError("protocol", `${title} does not support sign-out for ${method.name}.`);
  }
  let validated: ReturnType<typeof buildAcpV135LogoutRequest>;
  try {
    validated = buildAcpV135LogoutRequest(input);
  } catch (error) {
    throw new ExternalAgentError("protocol", error instanceof Error ? error.message : "Invalid logout request.");
  }
  if (signal.aborted) {
    throw new ExternalAgentError("agent_error", "Sign-out was cancelled.");
  }
  const useLegacy = capabilities.logoutMethod === "logout";
  const request = peer.request(
    useLegacy ? "logout" : validated.method,
    useLegacy ? {} : validated.params,
    { timeoutMs: SIGN_OUT_TIMEOUT_MS },
  );
  // Prevent unhandled rejection when abort wins the race before the peer closes or times out.
  void request.catch(() => undefined);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new ExternalAgentError("agent_error", "Sign-out was cancelled."));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([request, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}
