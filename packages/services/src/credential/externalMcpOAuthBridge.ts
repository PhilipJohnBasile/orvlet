// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Loopback PKCE OAuth bridge for `createExternalMcpSignInController`
// (specs/composer-and-thread-ergonomics.md). Uses a Node-only dynamic import so renderer
// bundles remain free of `node:http` / `node:crypto`.

import type { ExternalMcpSignInPrompt } from "@orvlet/shared/external-mcp-signin";
import type { ServiceLogger } from "../logger/serviceLogger.js";
import type {
  ExternalAgentOAuthConfig,
  ExternalAgentOAuthOptions,
  ExternalAgentOAuthResult,
  ExternalAgentOAuthTokens,
} from "./externalAgentOAuth.js";

/** Loopback PKCE authorization-code flow descriptor executed via `runExternalAgentOAuth`. */
export interface ExternalMcpOAuthFlowRequest {
  config: Omit<ExternalAgentOAuthConfig, "agentKind" | "serverName">;
  handoff?: (tokens: ExternalAgentOAuthTokens) => void | Promise<void>;
  timeoutMs?: number;
}

export type ExternalAgentOAuthRunner = (
  options: ExternalAgentOAuthOptions,
) => Promise<ExternalAgentOAuthResult>;

export interface ExternalMcpOAuthBridgeResult {
  status: "completed" | "cancelled" | "error";
  authHost?: string;
  message?: string;
  error?: string;
}

async function loadDefaultOAuthRunner(): Promise<ExternalAgentOAuthRunner | null> {
  if (typeof process === "undefined" || !process.versions?.node) return null;
  // Indirection keeps browser renderer bundles (Vite) free of Node-only `node:http`/`node:crypto`.
  const modulePath = "./externalAgentOAuth.js";
  const mod = (await import(/* @vite-ignore */ modulePath)) as {
    runExternalAgentOAuth?: ExternalAgentOAuthRunner;
  };
  return typeof mod.runExternalAgentOAuth === "function" ? mod.runExternalAgentOAuth : null;
}

function hostFromOrigin(origin: string | undefined): string | undefined {
  if (!origin) return undefined;
  try {
    return new URL(origin).host;
  } catch {
    return undefined;
  }
}

export async function resolveExternalMcpOAuthRunner(
  override: ExternalAgentOAuthRunner | undefined,
): Promise<ExternalAgentOAuthRunner | null> {
  if (override) return override;
  try {
    return await loadDefaultOAuthRunner();
  } catch {
    return null;
  }
}

export async function runExternalMcpOAuthBridge(input: {
  runner: ExternalAgentOAuthRunner;
  prompt: ExternalMcpSignInPrompt;
  oauthRequest: ExternalMcpOAuthFlowRequest;
  openExternal: (url: string) => Promise<{ opened: boolean }>;
  onAuthorizationUrl?: (url: string) => void | Promise<void>;
  fetchFn?: typeof fetch;
  signal: AbortSignal;
  logger: ServiceLogger;
}): Promise<ExternalMcpOAuthBridgeResult> {
  const { runner, prompt, oauthRequest, openExternal, onAuthorizationUrl, fetchFn, signal, logger } = input;
  const outcome = await runner({
    config: {
      ...oauthRequest.config,
      agentKind: prompt.agentKind,
      serverName: prompt.serverName,
    },
    openExternal,
    ...(onAuthorizationUrl ? { onAuthorizationUrl } : {}),
    ...(oauthRequest.handoff ? { handoff: oauthRequest.handoff } : {}),
    ...(fetchFn ? { fetchFn } : {}),
    ...(oauthRequest.timeoutMs !== undefined ? { timeoutMs: oauthRequest.timeoutMs } : {}),
    signal,
    logger,
  });
  const authHost = hostFromOrigin(outcome.authorizationOrigin);
  if (outcome.status === "authorized") {
    return {
      status: "completed",
      ...(authHost ? { authHost } : {}),
      message: `Sign-in completed (${outcome.authorizationOrigin}).`,
    };
  }
  if (outcome.status === "cancelled") {
    return {
      status: "cancelled",
      ...(authHost ? { authHost } : {}),
      message: outcome.error,
    };
  }
  return {
    status: "error",
    ...(authHost ? { authHost } : {}),
    error: outcome.error,
  };
}
