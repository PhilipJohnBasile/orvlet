// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Service controller for inline external-agent MCP OAuth sign-in from timeline warnings
// (specs/composer-and-thread-ergonomics.md). Never fabricates or stores external credentials,
// and never logs URLs with query strings, state tokens, authorization codes, or secrets.

import {
  formatExternalMcpSafeDestination,
  validateExternalMcpSignInUrl,
  type ExternalMcpAgentKind,
  type ExternalMcpSignInPrompt,
} from "@orvlet/shared/external-mcp-signin";
import { createServiceLogger, type ServiceLogger } from "../logger/serviceLogger.js";
import {
  resolveExternalMcpOAuthRunner,
  runExternalMcpOAuthBridge,
  type ExternalAgentOAuthRunner,
  type ExternalMcpOAuthFlowRequest,
} from "./externalMcpOAuthBridge.js";
import type { McpOAuthCredentialHost } from "./mcpOAuthCredentialHost.js";

export type { ExternalAgentOAuthRunner, ExternalMcpOAuthFlowRequest };

export type ExternalMcpSignInStatus = "idle" | "pending" | "completed" | "error" | "cancelled";

export interface ExternalMcpSignInState {
  fingerprint: string;
  serverName: string;
  status: ExternalMcpSignInStatus;
  authHost?: string;
  message?: string;
  error?: string;
  attemptId: number;
  updatedAt: number;
}

export interface ManagedMcpSignInResult {
  status: "opened" | "completed" | "oauth" | "error";
  authUrl?: string;
  /** When provided, the controller executes the hardened loopback PKCE OAuth flow directly. */
  oauth?: ExternalMcpOAuthFlowRequest;
  message?: string;
  error?: string;
}

export interface ExternalMcpSignInControllerOptions {
  openExternal: (url: string) => Promise<{ opened: boolean }>;
  /** Optional bridge into Orvlet-managed MCP OAuth sign-in when no inline URL was supplied. */
  startManagedSignIn?: (input: {
    serverName: string;
    agentKind: ExternalMcpAgentKind;
    credentialHost?: McpOAuthCredentialHost;
  }) => Promise<ManagedMcpSignInResult>;
  /** Optional resolver supplying PKCE OAuth endpoints for external-agent loopback sign-in. */
  resolveOAuthConfig?: (input: {
    serverName: string;
    agentKind: ExternalMcpAgentKind;
    credentialHost?: McpOAuthCredentialHost;
  }) => Promise<ExternalMcpOAuthFlowRequest | null> | ExternalMcpOAuthFlowRequest | null;
  /** Optional OAuth runner override (defaults to `runExternalAgentOAuth` in Node runtimes). */
  runOAuth?: ExternalAgentOAuthRunner;
  /** Optional hook receiving the validated PKCE authorization URL (for UI display or tests). */
  onAuthorizationUrl?: (url: string) => void | Promise<void>;
  /** Optional fetch implementation forwarded to `runExternalAgentOAuth`. */
  fetchFn?: typeof fetch;
  /** Optional Host MCP OAuth credential store passed through to managed sign-in flows. */
  credentialHost?: McpOAuthCredentialHost;
  logger?: ServiceLogger;
  now?: () => number;
}

export interface ExternalMcpSignInController {
  getState: (fingerprint: string) => ExternalMcpSignInState | undefined;
  subscribe: (listener: () => void) => () => void;
  signIn: (prompt: ExternalMcpSignInPrompt) => Promise<ExternalMcpSignInState>;
  cancel: (fingerprint: string) => void;
  reset: (fingerprint: string) => void;
}

export function createExternalMcpSignInController(
  options: ExternalMcpSignInControllerOptions,
): ExternalMcpSignInController {
  const logger = options.logger ?? createServiceLogger("external-mcp-signin");
  const now = options.now ?? (() => Date.now());
  const states = new Map<string, ExternalMcpSignInState>();
  const latestAttemptByFingerprint = new Map<string, number>();
  const activeAborts = new Map<string, AbortController>();
  const listeners = new Set<() => void>();
  let nextAttemptSeq = 0;

  const abortActive = (fingerprint: string): void => {
    const controller = activeAborts.get(fingerprint);
    if (!controller) return;
    activeAborts.delete(fingerprint);
    controller.abort();
  };

  const notify = (): void => {
    for (const listener of listeners) {
      listener();
    }
  };

  const setState = (state: ExternalMcpSignInState): ExternalMcpSignInState => {
    states.set(state.fingerprint, state);
    notify();
    return state;
  };

  const isCurrentAttempt = (fingerprint: string, attemptId: number): boolean =>
    latestAttemptByFingerprint.get(fingerprint) === attemptId;

  const staleAttemptState = (prompt: ExternalMcpSignInPrompt, attemptId: number): ExternalMcpSignInState =>
    states.get(prompt.fingerprint) ?? {
      fingerprint: prompt.fingerprint,
      serverName: prompt.serverName,
      status: "cancelled",
      attemptId,
      updatedAt: now(),
    };

  const launchValidatedUrl = async (
    prompt: ExternalMcpSignInPrompt,
    rawUrl: string,
    attemptId: number,
  ): Promise<ExternalMcpSignInState> => {
    const validated = validateExternalMcpSignInUrl(rawUrl);
    if (!validated.valid || !validated.url) {
      logger.warn(undefined, "Blocked unsafe MCP sign-in URL", {
        serverName: prompt.serverName,
        agentKind: prompt.agentKind,
        reason: validated.reason ?? "invalid",
      });
      return setState({
        fingerprint: prompt.fingerprint,
        serverName: prompt.serverName,
        status: "error",
        error: validated.reason ?? "Authorization URL failed safety validation.",
        attemptId,
        updatedAt: now(),
      });
    }

    const safeDestination = formatExternalMcpSafeDestination(validated.url) ?? validated.host ?? "browser";
    logger.info(undefined, "Launching external MCP OAuth sign-in in user browser", {
      serverName: prompt.serverName,
      agentKind: prompt.agentKind,
      destination: safeDestination,
      isLoopback: Boolean(validated.isLoopback),
    });

    try {
      const outcome = await options.openExternal(validated.url);
      if (!isCurrentAttempt(prompt.fingerprint, attemptId)) {
        return staleAttemptState(prompt, attemptId);
      }
      if (!outcome.opened) {
        return setState({
          fingerprint: prompt.fingerprint,
          serverName: prompt.serverName,
          status: "error",
          authHost: validated.host,
          error: "Could not open the system browser for MCP sign-in.",
          attemptId,
          updatedAt: now(),
        });
      }
      return setState({
        fingerprint: prompt.fingerprint,
        serverName: prompt.serverName,
        status: "completed",
        authHost: validated.host,
        message: `Browser opened (${safeDestination}). Complete sign-in there, then retry.`,
        attemptId,
        updatedAt: now(),
      });
    } catch {
      if (!isCurrentAttempt(prompt.fingerprint, attemptId)) {
        return staleAttemptState(prompt, attemptId);
      }
      logger.warn(undefined, "External browser launch failed for MCP sign-in", {
        serverName: prompt.serverName,
        agentKind: prompt.agentKind,
        destination: safeDestination,
      });
      return setState({
        fingerprint: prompt.fingerprint,
        serverName: prompt.serverName,
        status: "error",
        authHost: validated.host,
        error: "Opening the browser failed. Retry sign-in or open MCP settings.",
        attemptId,
        updatedAt: now(),
      });
    }
  };

  const runPkceOAuthFlow = async (
    prompt: ExternalMcpSignInPrompt,
    oauthRequest: ExternalMcpOAuthFlowRequest,
    attemptId: number,
  ): Promise<ExternalMcpSignInState> => {
    const runner = await resolveExternalMcpOAuthRunner(options.runOAuth);
    if (!isCurrentAttempt(prompt.fingerprint, attemptId)) {
      return staleAttemptState(prompt, attemptId);
    }
    if (!runner) {
      return setState({
        fingerprint: prompt.fingerprint,
        serverName: prompt.serverName,
        status: "error",
        error: `Loopback OAuth sign-in for "${prompt.serverName}" is unavailable in this environment.`,
        attemptId,
        updatedAt: now(),
      });
    }

    const abortController = new AbortController();
    activeAborts.set(prompt.fingerprint, abortController);
    try {
      const outcome = await runExternalMcpOAuthBridge({
        runner,
        prompt,
        oauthRequest,
        openExternal: options.openExternal,
        ...(options.onAuthorizationUrl ? { onAuthorizationUrl: options.onAuthorizationUrl } : {}),
        ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
        signal: abortController.signal,
        logger,
      });
      if (!isCurrentAttempt(prompt.fingerprint, attemptId)) {
        return staleAttemptState(prompt, attemptId);
      }
      return setState({
        fingerprint: prompt.fingerprint,
        serverName: prompt.serverName,
        status: outcome.status,
        ...(outcome.authHost ? { authHost: outcome.authHost } : {}),
        ...(outcome.message ? { message: outcome.message } : {}),
        ...(outcome.error ? { error: outcome.error } : {}),
        attemptId,
        updatedAt: now(),
      });
    } catch {
      if (!isCurrentAttempt(prompt.fingerprint, attemptId)) {
        return staleAttemptState(prompt, attemptId);
      }
      return setState({
        fingerprint: prompt.fingerprint,
        serverName: prompt.serverName,
        status: "error",
        error: `OAuth sign-in for ${prompt.serverName} failed.`,
        attemptId,
        updatedAt: now(),
      });
    } finally {
      if (activeAborts.get(prompt.fingerprint) === abortController) {
        activeAborts.delete(prompt.fingerprint);
      }
    }
  };

  return {
    getState: (fingerprint) => states.get(fingerprint),

    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    cancel: (fingerprint) => {
      abortActive(fingerprint);
      const prev = states.get(fingerprint);
      const attemptId = ++nextAttemptSeq;
      latestAttemptByFingerprint.set(fingerprint, attemptId);
      if (!prev) return;
      setState({
        ...prev,
        status: "cancelled",
        message: "Sign-in cancelled.",
        error: undefined,
        attemptId,
        updatedAt: now(),
      });
    },

    reset: (fingerprint) => {
      abortActive(fingerprint);
      latestAttemptByFingerprint.delete(fingerprint);
      if (states.delete(fingerprint)) {
        notify();
      }
    },

    signIn: async (prompt) => {
      abortActive(prompt.fingerprint);
      const attemptId = ++nextAttemptSeq;
      latestAttemptByFingerprint.set(prompt.fingerprint, attemptId);
      setState({
        fingerprint: prompt.fingerprint,
        serverName: prompt.serverName,
        status: "pending",
        ...(prompt.authHost ? { authHost: prompt.authHost } : {}),
        message: `Starting sign-in for ${prompt.serverName}…`,
        attemptId,
        updatedAt: now(),
      });

      if (prompt.authUrl) {
        return launchValidatedUrl(prompt, prompt.authUrl, attemptId);
      }

      if (options.resolveOAuthConfig) {
        try {
          const oauthRequest = await options.resolveOAuthConfig({
            serverName: prompt.serverName,
            agentKind: prompt.agentKind,
            ...(options.credentialHost ? { credentialHost: options.credentialHost } : {}),
          });
          if (!isCurrentAttempt(prompt.fingerprint, attemptId)) {
            return staleAttemptState(prompt, attemptId);
          }
          if (oauthRequest) {
            return runPkceOAuthFlow(prompt, oauthRequest, attemptId);
          }
        } catch {
          if (!isCurrentAttempt(prompt.fingerprint, attemptId)) {
            return staleAttemptState(prompt, attemptId);
          }
          logger.warn(undefined, "External OAuth configuration lookup failed", {
            serverName: prompt.serverName,
            agentKind: prompt.agentKind,
          });
          return setState({
            fingerprint: prompt.fingerprint,
            serverName: prompt.serverName,
            status: "error",
            error: `OAuth configuration for ${prompt.serverName} could not be resolved.`,
            attemptId,
            updatedAt: now(),
          });
        }
      }

      if (options.startManagedSignIn) {
        try {
          logger.info(undefined, "Delegating MCP sign-in to managed OAuth flow", {
            serverName: prompt.serverName,
            agentKind: prompt.agentKind,
          });
          const managed = await options.startManagedSignIn({
            serverName: prompt.serverName,
            agentKind: prompt.agentKind,
            ...(options.credentialHost ? { credentialHost: options.credentialHost } : {}),
          });
          if (!isCurrentAttempt(prompt.fingerprint, attemptId)) {
            return staleAttemptState(prompt, attemptId);
          }
          if (managed.oauth) {
            return runPkceOAuthFlow(prompt, managed.oauth, attemptId);
          }
          if (managed.authUrl) {
            return launchValidatedUrl(prompt, managed.authUrl, attemptId);
          }
          if (managed.status === "completed" || managed.status === "opened") {
            return setState({
              fingerprint: prompt.fingerprint,
              serverName: prompt.serverName,
              status: "completed",
              message: managed.message ?? `Sign-in started for ${prompt.serverName}.`,
              attemptId,
              updatedAt: now(),
            });
          }
          return setState({
            fingerprint: prompt.fingerprint,
            serverName: prompt.serverName,
            status: "error",
            error: managed.error ?? `Sign-in for ${prompt.serverName} could not be started.`,
            attemptId,
            updatedAt: now(),
          });
        } catch {
          if (!isCurrentAttempt(prompt.fingerprint, attemptId)) {
            return staleAttemptState(prompt, attemptId);
          }
          logger.warn(undefined, "Managed MCP sign-in failed", {
            serverName: prompt.serverName,
            agentKind: prompt.agentKind,
          });
          return setState({
            fingerprint: prompt.fingerprint,
            serverName: prompt.serverName,
            status: "error",
            error: `Managed OAuth sign-in for ${prompt.serverName} failed.`,
            attemptId,
            updatedAt: now(),
          });
        }
      }

      return setState({
        fingerprint: prompt.fingerprint,
        serverName: prompt.serverName,
        status: "error",
        error:
          prompt.rejectedUrlReason ??
          `No authorization URL was provided for "${prompt.serverName}". Open MCP settings to authenticate.`,
        attemptId,
        updatedAt: now(),
      });
    },
  };
}
