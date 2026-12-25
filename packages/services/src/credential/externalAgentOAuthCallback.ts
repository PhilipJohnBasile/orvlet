// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Ephemeral 127.0.0.1 OAuth callback listener for the external-agent sign-in flow
// (specs/composer-and-thread-ergonomics.md). One transaction, exact state, static responses.
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { externalAgentOAuthFailureText, isExactExternalAgentOAuthCallback } from "@orvlet/shared/external-agent-oauth";

const LOOPBACK = "127.0.0.1";
const SUCCESS_PAGE = "Sign-in complete. You can close this window and return to Orvlet.";
const FAILURE_PAGE = "Sign-in could not be completed. Return to Orvlet and try again.";

export interface ExternalAgentOAuthCallbackAnswer {
  code: string;
}

export class ExternalAgentOAuthCallbackError extends Error {
  constructor(
    readonly status: "denied" | "failed",
    message: string,
  ) {
    super(message);
  }
}

export interface ExternalAgentOAuthCallbackServer {
  callbackUrl: string;
  waitForCallback(): Promise<ExternalAgentOAuthCallbackAnswer>;
  close(): Promise<void>;
}

function writePage(
  response: ServerResponse,
  status: number,
  text: string,
  extraHeaders?: Record<string, string>,
): void {
  response.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    Connection: "close",
    ...extraHeaders,
  });
  response.end(text);
}

const RAW_TRAVERSAL_RE = /(?:^|\/)\.\.(?:\/|$)|%2e%2e|%2e\.|\.%2e|\\|%5c/iu;

function extractRawPathname(rawUrl: string): { ok: true; pathname: string } | { ok: false } {
  if (!rawUrl || !rawUrl.startsWith("/") || rawUrl.startsWith("//")) return { ok: false };
  const queryStart = rawUrl.indexOf("?");
  const hashStart = rawUrl.indexOf("#");
  const cut =
    queryStart === -1
      ? hashStart === -1
        ? rawUrl.length
        : hashStart
      : hashStart === -1
        ? queryStart
        : Math.min(queryStart, hashStart);
  const rawPathname = rawUrl.slice(0, cut);
  if (RAW_TRAVERSAL_RE.test(rawPathname)) return { ok: false };
  return { ok: true, pathname: rawPathname };
}

function sameSecret(left: string, right: string): boolean {
  const a = createHash("sha256").update(left, "utf8").digest();
  const b = createHash("sha256").update(right, "utf8").digest();
  return timingSafeEqual(a, b);
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

/**
 * Binds `127.0.0.1:0` at the exact callback path for one transaction. A wrong path is `404`; a
 * wrong or missing `state` is `400` and leaves the transaction pending, so a stale browser tab
 * can never cancel or hijack a live sign-in. The first matching success or error wins.
 */
export async function startExternalAgentOAuthCallbackServer(input: {
  callbackPath: string;
  state: string;
}): Promise<ExternalAgentOAuthCallbackServer> {
  let settled = false;
  let resolveCallback: (answer: ExternalAgentOAuthCallbackAnswer) => void = () => undefined;
  let rejectCallback: (error: ExternalAgentOAuthCallbackError) => void = () => undefined;
  const answer = new Promise<ExternalAgentOAuthCallbackAnswer>((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });
  void answer.catch(() => undefined);

  const server = createServer((request, response) => {
    if (settled) {
      writePage(response, 400, FAILURE_PAGE);
      return;
    }
    if (request.method !== "GET") {
      writePage(response, 405, FAILURE_PAGE, { Allow: "GET" });
      return;
    }
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    if (port <= 0 || request.headers.host !== `${LOOPBACK}:${port}`) {
      writePage(response, 400, FAILURE_PAGE);
      return;
    }
    const rawPath = extractRawPathname(request.url ?? "");
    if (!rawPath.ok) {
      writePage(response, 400, FAILURE_PAGE);
      return;
    }
    if (rawPath.pathname !== input.callbackPath) {
      writePage(response, 404, FAILURE_PAGE);
      return;
    }
    let requestUrl: URL;
    try {
      requestUrl = new URL(request.url!, `http://${LOOPBACK}:${port}`);
    } catch {
      writePage(response, 400, FAILURE_PAGE);
      return;
    }
    const absolute = `http://${LOOPBACK}:${port}${requestUrl.pathname}`;
    if (!isExactExternalAgentOAuthCallback(absolute, `http://${LOOPBACK}:${port}${input.callbackPath}`)) {
      writePage(response, 404, FAILURE_PAGE);
      return;
    }
    const state = requestUrl.searchParams.get("state") ?? "";
    if (!sameSecret(state, input.state)) {
      writePage(response, 400, FAILURE_PAGE);
      return;
    }
    const oauthError = requestUrl.searchParams.get("error");
    if (oauthError) {
      writePage(response, 400, FAILURE_PAGE);
      settled = true;
      rejectCallback(new ExternalAgentOAuthCallbackError("denied", externalAgentOAuthFailureText(oauthError)));
      return;
    }
    const code = requestUrl.searchParams.get("code") ?? "";
    if (!code || code.length > 4_096) {
      writePage(response, 400, FAILURE_PAGE);
      settled = true;
      rejectCallback(
        new ExternalAgentOAuthCallbackError("failed", "The authorization response did not include a usable code."),
      );
      return;
    }
    writePage(response, 200, SUCCESS_PAGE);
    settled = true;
    resolveCallback({ code });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(0, LOOPBACK);
    });
  } catch (error) {
    await closeServer(server);
    throw error;
  }
  const address = server.address();
  if (typeof address !== "object" || !address) {
    await closeServer(server);
    throw new Error("The loopback callback listener did not get an address.");
  }
  const { port } = address as AddressInfo;
  return {
    callbackUrl: `http://${LOOPBACK}:${port}${input.callbackPath}`,
    waitForCallback: () => answer,
    close: () => closeServer(server),
  };
}
