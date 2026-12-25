// Opens an external agent only to run its own sign-in (specs/external-agents.md, "Sign-in", row 3097).
import { AcpAgentConnection, type AcpConnectionStartOptions } from "./acp-connection.js";
import type { AcpAuthMethod } from "./acp-wire.js";

export type { AcpAuthMethod };

export interface AgentSignInSession {
  methods: AcpAuthMethod[];
  /** True only when the agent announced `agentCapabilities.auth.logout`. */
  canSignOut: boolean;
  /** Resolves when the agent confirms the sign-in; rejects on failure or cancel. */
  signIn(methodId: string, signal: AbortSignal): Promise<void>;
  /** Calls ACP v1.35 `auth/logout` (or legacy `logout`) when advertised by the agent. */
  signOut(methodId: string, signal: AbortSignal, options?: { revokeRemoteSession?: boolean }): Promise<void>;
  close(): Promise<void>;
}

/** Starts the agent only to read its sign-in methods and run one. Nothing is sent to a model. */
export async function openAgentSignIn(options: AcpConnectionStartOptions): Promise<AgentSignInSession> {
  const connection = await AcpAgentConnection.start(options);
  return {
    methods: connection.capabilities.authMethods,
    canSignOut: connection.capabilities.canLogout,
    signIn: (methodId, signal) => connection.authenticate(methodId, signal),
    signOut: (methodId, signal, signOutOptions) => connection.logout(methodId, signal, signOutOptions),
    close: () => connection.close(),
  };
}
