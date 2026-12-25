import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AgentLauncherProtocol, NormalizedAgentLauncherEndpoint } from "@orvlet/shared/agent-launchers";
import { promptTokensFromResponseText } from "@orvlet/shared/agent-prompt-fit";

const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_RESPONSE_SCAN_CHARS = 64 * 1024;
const SENSITIVE_REQUEST_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "anthropic-api-key",
  "cookie",
  "origin",
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "expect",
  "upgrade",
]);
const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  "connection",
  "content-length",
  "content-encoding",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "set-cookie",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export interface AgentLauncherCheckProxy {
  /** Same protocol and endpoint path as the selected server, hosted on loopback for this check. */
  endpoint: NormalizedAgentLauncherEndpoint;
  /** True only after the selected model endpoint received the challenged inference and returned it. */
  hasVerifiedInferenceResponse(): boolean;
  /** Size in characters of the first matching check request (the agent's whole startup prompt), or null. */
  firstCheckRequestCharacters(): number | null;
  /** The model server's own prompt-token count for that request (its tokenizer, chat template applied), or null. */
  firstCheckPromptTokens(): number | null;
  close(): Promise<void>;
}

function engineAgentKeyHeaders(input: {
  key: string | undefined;
  endpoint: NormalizedAgentLauncherEndpoint;
}): Record<string, string> | undefined {
  if (input.key === undefined) return undefined;
  if (!/^orvlet-agent-[0-9a-f]{64}$/.test(input.key)) {
    throw new Error("The Orvlet Engine agent key is not valid.");
  }
  const origin = new URL(input.endpoint.origin);
  if (
    origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" || !origin.port ||
    origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash ||
    input.endpoint.path !== "/v1" || input.endpoint.base !== `${origin.origin}/v1`
  ) {
    throw new Error("An Orvlet Engine agent key may only be sent to its loopback /v1 gateway.");
  }
  return input.endpoint.protocol === "anthropic-messages"
    ? { "x-api-key": input.key }
    : { authorization: `Bearer ${input.key}` };
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.byteLength;
    if (bytes > MAX_REQUEST_BYTES) throw new Error("The agent check request exceeded the size limit.");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

export function expectedInferencePath(endpointPath: string, protocol: AgentLauncherProtocol): string {
  if (protocol === "anthropic-messages") {
    const basePath = endpointPath.replace(/\/v1$/, "");
    return `${basePath}/v1/messages`;
  }
  const suffix = protocol === "openai-responses" ? "/responses" : "/chat/completions";
  return `${endpointPath}${suffix}` || suffix;
}

/**
 * The visible text of one parsed response event. Streaming servers split the answer across
 * deltas, so the challenge can only be witnessed in the concatenated text, never in the raw
 * framed bytes (JSON syntax sits between the pieces).
 */
function eventText(protocol: AgentLauncherProtocol, parsed: unknown): string {
  if (!parsed || typeof parsed !== "object") return "";
  const record = parsed as Record<string, unknown>;
  if (protocol === "anthropic-messages") {
    const delta = record.delta as Record<string, unknown> | undefined;
    if (record.type === "content_block_delta" && delta?.type === "text_delta" && typeof delta.text === "string") return delta.text;
    if (Array.isArray(record.content)) {
      return record.content
        .map((block) => (block && typeof block === "object" && typeof (block as Record<string, unknown>).text === "string" ? ((block as Record<string, unknown>).text as string) : ""))
        .join("");
    }
    return "";
  }
  if (protocol === "openai-responses") {
    if (record.type === "response.output_text.delta" && typeof record.delta === "string") return record.delta;
    if (Array.isArray(record.output)) {
      return record.output
        .flatMap((item) => {
          const content = item && typeof item === "object" ? (item as Record<string, unknown>).content : undefined;
          return Array.isArray(content) ? content : [];
        })
        .map((part) => (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string" ? ((part as Record<string, unknown>).text as string) : ""))
        .join("");
    }
    return "";
  }
  if (Array.isArray(record.choices)) {
    return record.choices
      .map((choice) => {
        if (!choice || typeof choice !== "object") return "";
        const entry = choice as Record<string, unknown>;
        const delta = entry.delta as Record<string, unknown> | undefined;
        if (typeof delta?.content === "string") return delta.content;
        const message = entry.message as Record<string, unknown> | undefined;
        return typeof message?.content === "string" ? message.content : "";
      })
      .join("");
  }
  return "";
}

/** Text extracted from one chunk of an inference response (SSE `data:` lines or one JSON body). */
function responseText(protocol: AgentLauncherProtocol, text: string): string {
  let extracted = "";
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("data:")) continue;
    const json = trimmed.startsWith("data:") ? trimmed.slice("data:".length).trim() : trimmed;
    if (!json.startsWith("{")) continue;
    try {
      extracted += eventText(protocol, JSON.parse(json));
    } catch {
      // A partial trailing event is re-scanned with the next chunk's tail window.
    }
  }
  return extracted;
}

function requestMatchesCheck(input: {
  method: string | undefined;
  pathname: string;
  expectedPath: string;
  body: Buffer;
  model: string;
  challenge: string;
}): boolean {
  if (input.method?.toUpperCase() !== "POST" || (input.pathname !== input.expectedPath && input.pathname !== `${input.expectedPath}/`)) return false;
  try {
    const parsed = JSON.parse(input.body.toString("utf8")) as { model?: unknown };
    return parsed.model === input.model && input.body.includes(input.challenge);
  } catch {
    return false;
  }
}

function allowedAgentCheckRoute(input: {
  method: string | undefined;
  pathname: string;
  modelPath: string;
  inferencePath: string;
}): boolean {
  const method = input.method?.toUpperCase();
  const isModelList = method === "GET" && (input.pathname === input.modelPath || input.pathname === `${input.modelPath}/`);
  const isInference = method === "POST" && (input.pathname === input.inferencePath || input.pathname === `${input.inferencePath}/`);
  return isModelList || isInference;
}

function filteredRequestHeaders(request: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined || SENSITIVE_REQUEST_HEADERS.has(name)) continue;
    headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  return headers;
}

function setFilteredResponseHeaders(response: ServerResponse, headers: Headers): void {
  headers.forEach((value, name) => {
    if (!HOP_BY_HOP_RESPONSE_HEADERS.has(name.toLowerCase())) response.setHeader(name, value);
  });
}

function waitForDrain(response: ServerResponse): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      response.off("drain", onDrain);
      response.off("close", onClose);
      response.off("error", onError);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error("Agent check client closed the connection."));
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    response.once("drain", onDrain);
    response.once("close", onClose);
    response.once("error", onError);
  });
}

function listen(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError);
      resolve();
    });
  });
}

function close(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

export async function createAgentLauncherCheckProxy(input: {
  endpoint: NormalizedAgentLauncherEndpoint;
  model: string;
  challenge: string;
  /** Target-scoped key resolved by the Host; never pass an ambient credential here. */
  engineAgentKey?: string;
}): Promise<AgentLauncherCheckProxy> {
  if (!/^ORVLET_CHECK_[0-9a-f]{32}$/.test(input.challenge)) throw new Error("The agent check challenge is not valid.");
  const trustedEngineHeaders = engineAgentKeyHeaders({ key: input.engineAgentKey, endpoint: input.endpoint });

  let verifiedResponses = 0;
  let firstCheckRequestCharacters: number | null = null;
  let firstCheckPromptTokens: number | null = null;
  let firstCheckResponseSeen = false;
  const expectedPath = expectedInferencePath(input.endpoint.path, input.endpoint.protocol);
  const modelPath = `${input.endpoint.path}/models`;
  const server = createServer((request, response) => {
    void (async () => {
      let requestUrl: URL;
      try {
        requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
      } catch {
        response.writeHead(400).end();
        return;
      }
      if (!allowedAgentCheckRoute({ method: request.method, pathname: requestUrl.pathname, modelPath, inferencePath: expectedPath })) {
        response.writeHead(404).end();
        return;
      }

      let body: Buffer;
      try {
        body = await readBody(request);
      } catch (error) {
        response.writeHead(error instanceof Error && error.message.includes("size limit") ? 413 : 400).end();
        return;
      }

      const isCheckInference = requestMatchesCheck({
        method: request.method,
        pathname: requestUrl.pathname,
        expectedPath,
        body,
        model: input.model,
        challenge: input.challenge,
      });
      if (isCheckInference && firstCheckRequestCharacters === null) {
        // The check prompt itself is a fixed short sentence plus the challenge; it is subtracted by the caller.
        firstCheckRequestCharacters = body.toString("utf8").length;
      }
      const upstreamUrl = new URL(`${requestUrl.pathname}${requestUrl.search}`, input.endpoint.origin);
      const method = request.method?.toUpperCase() ?? "GET";
      const controller = new AbortController();
      request.once("aborted", () => controller.abort());
      response.once("close", () => {
        if (!response.writableEnded) controller.abort();
      });

      let upstream: Response;
      try {
        const headers = filteredRequestHeaders(request);
        if (trustedEngineHeaders) {
          for (const [name, value] of new Headers(trustedEngineHeaders)) headers.set(name, value);
        }
        upstream = await fetch(upstreamUrl, {
          method,
          headers,
          ...(method === "GET" || method === "HEAD" ? {} : { body }),
          redirect: "manual",
          signal: controller.signal,
        });
      } catch {
        if (!response.headersSent) response.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
        response.end("The selected agent check endpoint could not be reached.");
        return;
      }

      if (upstream.status >= 300 && upstream.status < 400) {
        await upstream.body?.cancel().catch(() => undefined);
        response.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
        response.end("The selected endpoint redirected the agent check; redirects are not followed.");
        return;
      }

      response.statusCode = upstream.status;
      setFilteredResponseHeaders(response, upstream.headers);
      const countsUsage = isCheckInference && !firstCheckResponseSeen;
      if (countsUsage) firstCheckResponseSeen = true;
      let usageHead = "";
      let usageTail = "";
      let responseTail = "";
      let pendingLine = "";
      let extractedTail = "";
      let responseContainsChallenge = false;
      try {
        if (upstream.body) {
          for await (const value of upstream.body) {
            const chunk = Buffer.from(value);
            if (countsUsage) {
              const usageText = chunk.toString("utf8");
              if (usageHead.length < MAX_RESPONSE_SCAN_CHARS) usageHead += usageText;
              usageTail = (usageTail + usageText).slice(-MAX_RESPONSE_SCAN_CHARS);
            }
            if (isCheckInference && !responseContainsChallenge) {
              const text = chunk.toString("utf8");
              const scan = responseTail + text;
              responseContainsChallenge = scan.includes(input.challenge);
              responseTail = scan.slice(-Math.min(MAX_RESPONSE_SCAN_CHARS, input.challenge.length + 8));
              // Streamed answers split the challenge across framed deltas; witness it in the
              // concatenated protocol text as well.
              pendingLine += text;
              const lines = pendingLine.split(/\r?\n/u);
              pendingLine = lines.pop() ?? "";
              if (lines.length > 0) {
                extractedTail = (extractedTail + responseText(input.endpoint.protocol, lines.join("\n"))).slice(-MAX_RESPONSE_SCAN_CHARS);
                responseContainsChallenge ||= extractedTail.includes(input.challenge);
              }
            }
            if (!response.write(chunk)) await waitForDrain(response);
          }
          if (isCheckInference && !responseContainsChallenge && pendingLine) {
            extractedTail = (extractedTail + responseText(input.endpoint.protocol, pendingLine)).slice(-MAX_RESPONSE_SCAN_CHARS);
            responseContainsChallenge = extractedTail.includes(input.challenge);
          }
        }
        response.end();
      } catch {
        if (!response.writableEnded) response.destroy();
        return;
      }
      if (countsUsage && upstream.status >= 200 && upstream.status < 300) firstCheckPromptTokens = promptTokensFromResponseText(`${usageHead}\n${usageTail}`);
      if (isCheckInference && upstream.status >= 200 && upstream.status < 300 && responseContainsChallenge) {
        verifiedResponses += 1;
      }
    })();
  });

  await listen(server);
  const address = server.address();
  if (!address || typeof address === "string") {
    await close(server);
    throw new Error("The agent check proxy did not receive a loopback port.");
  }
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    endpoint: {
      base: `${origin}${input.endpoint.path}`,
      origin,
      path: input.endpoint.path,
      protocol: input.endpoint.protocol,
    },
    hasVerifiedInferenceResponse: () => verifiedResponses > 0,
    firstCheckRequestCharacters: () => firstCheckRequestCharacters,
    firstCheckPromptTokens: () => firstCheckPromptTokens,
    close: () => close(server),
  };
}
