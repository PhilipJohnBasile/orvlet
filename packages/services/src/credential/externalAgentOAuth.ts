// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// External-agent OAuth authorization-code flow with PKCE S256 and an ephemeral loopback callback
// server (specs/composer-and-thread-ergonomics.md). Orvlet performs the browser redirect and hands
// the resulting token set to the agent's own sign-in bridge once; it never stores the tokens,
// returns them to callers, or logs the state, verifier, code or tokens.
import { createHash, randomBytes } from "node:crypto";
import {
  buildExternalAgentOAuthAuthorizationUrl,
  EXTERNAL_AGENT_OAUTH_CALLBACK_PATH,
  EXTERNAL_AGENT_OAUTH_MAX_TTL_MS,
  externalAgentOAuthFailureText,
  validateExternalAgentOAuthEndpoint,
} from "@orvlet/shared/external-agent-oauth";
import type { ExternalMcpAgentKind } from "@orvlet/shared/external-mcp-signin";
import { createServiceLogger, type ServiceLogger } from "../logger/serviceLogger.js";
import {
  ExternalAgentOAuthCallbackError,
  startExternalAgentOAuthCallbackServer,
  type ExternalAgentOAuthCallbackAnswer,
} from "./externalAgentOAuthCallback.js";

const MAX_TOKEN_RESPONSE_BYTES = 256 * 1024;
const TOKEN_EXCHANGE_TIMEOUT_MS = 15_000;

export interface ExternalAgentPkcePair {
  verifier: string;
  challenge: string;
  method: "S256";
}

export interface ExternalAgentOAuthTokens {
  accessToken: string;
  tokenType: string;
  refreshToken?: string;
  expiresIn?: number;
  scope?: string;
}

export interface ExternalAgentOAuthConfig {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  clientId: string;
  scopes?: readonly string[];
  resource?: string;
  /** Exact loopback callback path; defaults to `/oauth/callback`. */
  redirectPath?: string;
  extraAuthorizationParams?: Readonly<Record<string, string>>;
  agentKind: ExternalMcpAgentKind;
  serverName: string;
}

export interface ExternalAgentOAuthOptions {
  config: ExternalAgentOAuthConfig;
  /** Opens the authorization URL in the user's browser; never called before the URL is validated. */
  openExternal?: (url: string) => Promise<{ opened: boolean }> | { opened: boolean };
  /** Called once with the validated URL so the host can show or drive it (tests use it as the browser). */
  onAuthorizationUrl?: (url: string) => void | Promise<void>;
  /** Receives the token set exactly once. The result never carries a token. */
  handoff?: (tokens: ExternalAgentOAuthTokens) => void | Promise<void>;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
  logger?: ServiceLogger;
  random?: (bytes: number) => Buffer;
}

export type ExternalAgentOAuthResult =
  | { status: "authorized"; authorizationOrigin: string; callbackUrl: string }
  | { status: "denied" | "timeout" | "cancelled" | "failed"; error: string; authorizationOrigin?: string };

class OAuthFlowError extends Error {
  constructor(
    readonly status: "denied" | "timeout" | "cancelled" | "failed",
    message: string,
  ) {
    super(message);
  }
}

/** Generates a fresh RFC 7636 verifier and its S256 challenge. */
export function createExternalAgentPkcePair(random: (bytes: number) => Buffer = randomBytes): ExternalAgentPkcePair {
  const verifier = random(64).toString("base64url");
  const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
  return { verifier, challenge, method: "S256" };
}

async function readBoundedText(response: Response): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_TOKEN_RESPONSE_BYTES) {
    throw new OAuthFlowError("failed", "The authorization server returned an oversized token response.");
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > MAX_TOKEN_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new OAuthFlowError("failed", "The authorization server returned an oversized token response.");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function parseTokenPayload(text: string): ExternalAgentOAuthTokens {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new OAuthFlowError("failed", "The authorization server returned an unreadable token response.");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new OAuthFlowError("failed", "The authorization server returned an invalid token response.");
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.error === "string") {
    throw new OAuthFlowError("failed", externalAgentOAuthFailureText(record.error));
  }
  if (typeof record.access_token !== "string" || record.access_token.length === 0 || record.access_token.length > 8_192) {
    throw new OAuthFlowError("failed", "The authorization server did not return an access token.");
  }
  const expiresIn =
    typeof record.expires_in === "number" && Number.isFinite(record.expires_in) && record.expires_in > 0
      ? Math.floor(record.expires_in)
      : undefined;
  return {
    accessToken: record.access_token,
    tokenType: typeof record.token_type === "string" && record.token_type ? record.token_type : "Bearer",
    ...(typeof record.refresh_token === "string" && record.refresh_token ? { refreshToken: record.refresh_token } : {}),
    ...(expiresIn !== undefined ? { expiresIn } : {}),
    ...(typeof record.scope === "string" ? { scope: record.scope } : {}),
  };
}

function defaultRedirectPath(path: string | undefined): string {
  const raw = path?.trim();
  if (!raw) return EXTERNAL_AGENT_OAUTH_CALLBACK_PATH;
  return raw.startsWith("/") ? raw : `/${raw}`;
}

/**
 * Runs one authorization-code transaction: validates the endpoints, starts an ephemeral
 * `127.0.0.1` callback listener, opens the PKCE URL, waits for the exact `state`, exchanges the
 * code and hands the token set to `handoff` once. The listener is always closed before returning.
 */
export async function runExternalAgentOAuth(options: ExternalAgentOAuthOptions): Promise<ExternalAgentOAuthResult> {
  const logger = options.logger ?? createServiceLogger("external-agent-oauth");
  const random = options.random ?? randomBytes;
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? EXTERNAL_AGENT_OAUTH_MAX_TTL_MS, 1), EXTERNAL_AGENT_OAUTH_MAX_TTL_MS);
  const config = options.config;
  const logContext = { agentKind: config.agentKind, serverName: config.serverName } as const;

  if (options.signal?.aborted) {
    return { status: "cancelled", error: "Sign-in was cancelled." };
  }
  const authEndpoint = validateExternalAgentOAuthEndpoint(config.authorizationEndpoint);
  if (!authEndpoint.ok) {
    logger.warn(undefined, "Refused external-agent OAuth endpoint", { ...logContext, status: "failed" });
    return { status: "failed", error: authEndpoint.reason ?? "The authorization endpoint is not usable." };
  }
  const tokenEndpoint = validateExternalAgentOAuthEndpoint(config.tokenEndpoint);
  if (!tokenEndpoint.ok) {
    logger.warn(undefined, "Refused external-agent OAuth token endpoint", { ...logContext, status: "failed" });
    return { status: "failed", error: tokenEndpoint.reason ?? "The token endpoint is not usable." };
  }
  const authorizationOrigin = authEndpoint.origin!;

  const pkce = createExternalAgentPkcePair(random);
  const state = random(32).toString("base64url");
  const callbackPath = defaultRedirectPath(config.redirectPath);
  if (!/^\/[A-Za-z0-9._~\-/]{0,200}$/u.test(callbackPath) || callbackPath.split("/").includes("..")) {
    logger.warn(undefined, "Refused external-agent OAuth callback path", { ...logContext, status: "failed" });
    return { status: "failed", error: "The OAuth callback path is not valid.", authorizationOrigin };
  }

  let callback: Awaited<ReturnType<typeof startExternalAgentOAuthCallbackServer>> | null = null;
  let timer: NodeJS.Timeout | null = null;
  let onAbort: (() => void) | null = null;

  try {
    callback = await startExternalAgentOAuthCallbackServer({ callbackPath, state });
    if (options.signal?.aborted) {
      logger.info(undefined, "External-agent OAuth sign-in cancelled", { ...logContext, status: "cancelled" });
      return { status: "cancelled", error: "Sign-in was cancelled.", authorizationOrigin };
    }
    const authorization = buildExternalAgentOAuthAuthorizationUrl({
      authorizationEndpoint: authEndpoint.url!,
      clientId: config.clientId,
      redirectUri: callback.callbackUrl,
      state,
      codeChallenge: pkce.challenge,
      ...(config.scopes ? { scopes: config.scopes } : {}),
      ...(config.resource ? { resource: config.resource } : {}),
      ...(config.extraAuthorizationParams ? { extraParams: config.extraAuthorizationParams } : {}),
    });
    if (!authorization.ok || !authorization.url) {
      logger.warn(undefined, "Refused external-agent OAuth authorization request", { ...logContext, status: "failed" });
      return { status: "failed", error: authorization.reason ?? "The authorization request is not valid.", authorizationOrigin };
    }

    type WaitOutcome =
      | { kind: "callback"; answer: ExternalAgentOAuthCallbackAnswer }
      | { kind: "callback-error"; error: unknown }
      | { kind: "timeout" }
      | { kind: "cancelled" };

    // Non-rejecting outcome promises guarantee no UnhandledPromiseRejection if onAuthorizationUrl
    // or openExternal throws, rejects, or returns { opened: false } while the timer/abort runs.
    const timeoutOutcome = new Promise<WaitOutcome>((resolve) => {
      timer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs);
      timer.unref?.();
    });
    const cancelledOutcome = new Promise<WaitOutcome>((resolve) => {
      if (!options.signal) return;
      if (options.signal.aborted) {
        resolve({ kind: "cancelled" });
        return;
      }
      onAbort = () => resolve({ kind: "cancelled" });
      options.signal.addEventListener("abort", onAbort, { once: true });
    });
    const callbackOutcome: Promise<WaitOutcome> = callback
      .waitForCallback()
      .then(
        (answer): WaitOutcome => ({ kind: "callback", answer }),
        (error): WaitOutcome => ({ kind: "callback-error", error }),
      );

    logger.info(undefined, "Starting external-agent OAuth sign-in", {
      ...logContext,
      status: "pending",
      destination: authorizationOrigin,
    });
    if (options.onAuthorizationUrl) await options.onAuthorizationUrl(authorization.url);
    if (options.signal?.aborted) {
      logger.info(undefined, "External-agent OAuth sign-in cancelled", { ...logContext, status: "cancelled" });
      return { status: "cancelled", error: "Sign-in was cancelled.", authorizationOrigin };
    }
    if (options.openExternal) {
      let opened: { opened: boolean };
      try {
        opened = await options.openExternal(authorization.url);
      } catch {
        opened = { opened: false };
      }
      if (options.signal?.aborted) {
        logger.info(undefined, "External-agent OAuth sign-in cancelled", { ...logContext, status: "cancelled" });
        return { status: "cancelled", error: "Sign-in was cancelled.", authorizationOrigin };
      }
      if (!opened.opened) {
        return { status: "failed", error: "Could not open the system browser for sign-in.", authorizationOrigin };
      }
    }

    const outcome = await Promise.race([callbackOutcome, timeoutOutcome, cancelledOutcome]);
    let answer: ExternalAgentOAuthCallbackAnswer;
    if (outcome.kind === "callback") {
      answer = outcome.answer;
    } else if (outcome.kind === "timeout") {
      logger.warn(undefined, "External-agent OAuth sign-in did not complete", { ...logContext, status: "timeout" });
      return {
        status: "timeout",
        error: "The sign-in timed out. Start it again.",
        authorizationOrigin,
      };
    } else if (outcome.kind === "cancelled") {
      logger.info(undefined, "External-agent OAuth sign-in cancelled", { ...logContext, status: "cancelled" });
      return {
        status: "cancelled",
        error: "Sign-in was cancelled.",
        authorizationOrigin,
      };
    } else {
      const flowError =
        outcome.error instanceof OAuthFlowError || outcome.error instanceof ExternalAgentOAuthCallbackError
          ? outcome.error
          : null;
      const status = flowError?.status ?? "failed";
      logger.warn(undefined, "External-agent OAuth sign-in did not complete", { ...logContext, status });
      return {
        status,
        error: flowError?.message ?? "The sign-in could not be completed.",
        authorizationOrigin,
      };
    }

    await exchangeAndHandoff({ options, config, pkce, callbackUrl: callback.callbackUrl, answer, fetchFn, logger, logContext });
    logger.info(undefined, "External-agent OAuth sign-in completed", { ...logContext, status: "authorized" });
    return { status: "authorized", authorizationOrigin, callbackUrl: callback.callbackUrl };
  } catch (error) {
    if (options.signal?.aborted) {
      logger.info(undefined, "External-agent OAuth sign-in cancelled", { ...logContext, status: "cancelled" });
      return { status: "cancelled", error: "Sign-in was cancelled.", authorizationOrigin };
    }
    const flowError = error instanceof OAuthFlowError ? error : null;
    logger.warn(undefined, "External-agent OAuth sign-in failed", {
      ...logContext,
      status: flowError?.status ?? "failed",
    });
    return {
      status: flowError?.status ?? "failed",
      error: flowError?.message ?? "The sign-in could not be completed.",
      authorizationOrigin,
    };
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort && options.signal) options.signal.removeEventListener("abort", onAbort);
    if (callback) await callback.close();
  }
}

async function exchangeAndHandoff(input: {
  options: ExternalAgentOAuthOptions;
  config: ExternalAgentOAuthConfig;
  pkce: ExternalAgentPkcePair;
  callbackUrl: string;
  answer: ExternalAgentOAuthCallbackAnswer;
  fetchFn: typeof fetch;
  logger: ServiceLogger;
  logContext: { agentKind: ExternalMcpAgentKind; serverName: string };
}): Promise<void> {
  const controller = new AbortController();
  const exchangeTimer = setTimeout(() => controller.abort(), TOKEN_EXCHANGE_TIMEOUT_MS);
  exchangeTimer.unref?.();
  const onOuterAbort = (): void => controller.abort();
  input.options.signal?.addEventListener("abort", onOuterAbort, { once: true });
  try {
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code: input.answer.code,
      redirect_uri: input.callbackUrl,
      client_id: input.config.clientId,
      code_verifier: input.pkce.verifier,
    });
    if (input.config.resource) body.set("resource", input.config.resource);
    let response: Response;
    try {
      response = await input.fetchFn(input.config.tokenEndpoint, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: body.toString(),
        redirect: "error",
        signal: controller.signal,
      });
    } catch {
      throw new OAuthFlowError("failed", "The token exchange did not complete. Try signing in again.");
    }
    const text = await readBoundedText(response);
    if (!response.ok) {
      let code: string | undefined;
      try {
        const parsed = JSON.parse(text) as { error?: unknown };
        if (typeof parsed.error === "string") code = parsed.error;
      } catch {
        // A non-JSON error body is never shown.
      }
      throw new OAuthFlowError("failed", externalAgentOAuthFailureText(code));
    }
    const tokens = parseTokenPayload(text);
    if (input.options.signal?.aborted) throw new OAuthFlowError("cancelled", "Sign-in was cancelled.");
    if (input.options.handoff) {
      try {
        await input.options.handoff(tokens);
      } catch {
        throw new OAuthFlowError("failed", "The agent could not accept the sign-in result.");
      }
    }
    input.logger.info(undefined, "External-agent OAuth token handoff completed", {
      ...input.logContext,
      status: "handed-off",
    });
  } finally {
    clearTimeout(exchangeTimer);
    input.options.signal?.removeEventListener("abort", onOuterAbort);
  }
}
