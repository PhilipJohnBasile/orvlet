// Credential broker of the allowlist proxy (specs/credential-broker.md). A sandboxed command calls
// `http://orvlet:<credential>@127.0.0.1:<port>/__orvlet_broker/<name>/<path>` (its
// `ORVLET_BROKER_<NAME>_URL`); the proxy forwards the request to the broker's service with the
// stored secret in the configured header. The secret never enters the command's environment,
// arguments or output, and is never logged.

import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Socket } from "node:net";
import {
  CREDENTIAL_BROKER_PATH_PREFIX,
  CREDENTIAL_BROKER_SECRET_ENV_PREFIX,
  type CredentialBrokerRule,
} from "@orvlet/shared/credential-broker";

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const DROPPED_REQUEST_HEADERS = new Set([
  "host",
  "authorization",
  "proxy-authorization",
  "proxy-connection",
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "upgrade",
  "transfer-encoding",
  "content-length",
]);
const DROPPED_RESPONSE_HEADERS = new Set(["connection", "keep-alive", "transfer-encoding", "content-length"]);

export type CredentialBrokerSecretProvider = (name: string) => Promise<string | undefined>;

/** Without a Host (the plain CLI) the secret comes from the agent's own environment. */
const environmentProvider: CredentialBrokerSecretProvider = async (name) =>
  process.env[`${CREDENTIAL_BROKER_SECRET_ENV_PREFIX}${name.toUpperCase().replace(/-/gu, "_")}`] || undefined;

let secretProvider: CredentialBrokerSecretProvider = environmentProvider;

/** Set by the protocol server: secrets come from the Host's credential store (`broker:<name>`). */
export function setCredentialBrokerSecretProvider(provider: CredentialBrokerSecretProvider | undefined): void {
  secretProvider = provider ?? environmentProvider;
}

/** The broker name and path of a request on the proxy itself, or undefined for any other request. */
export function parseBrokerRequestTarget(
  target: string,
  proxyPort: number | undefined,
): { name: string; path: string } | undefined {
  let path = target;
  if (!target.startsWith("/")) {
    // Absolute form through the proxy variables: only when it names the proxy itself.
    let url: URL;
    try {
      url = new URL(target);
    } catch {
      return undefined;
    }
    const local = url.hostname === "127.0.0.1" || url.hostname === "localhost";
    if (url.protocol !== "http:" || !local || Number(url.port) !== proxyPort) return undefined;
    path = `${url.pathname}${url.search}`;
  }
  if (!path.startsWith(CREDENTIAL_BROKER_PATH_PREFIX)) return undefined;
  const remainder = path.slice(CREDENTIAL_BROKER_PATH_PREFIX.length);
  const slash = remainder.search(/[/?]/u);
  const name = slash < 0 ? remainder : remainder.slice(0, slash);
  const rest = slash < 0 ? "/" : remainder.slice(slash).startsWith("?") ? `/${remainder.slice(slash)}` : remainder.slice(slash);
  return name ? { name, path: rest } : undefined;
}

/** Password from `Authorization: Basic …` (a direct request to the proxy carries it there). */
export function basicPasswordFromHeaders(headerLines: readonly string[], headerName: string): string | undefined {
  for (const line of headerLines) {
    const colon = line.indexOf(":");
    if (line.slice(0, colon).trim().toLowerCase() !== headerName) continue;
    const match = /^Basic\s+([A-Za-z0-9+/=]+)$/iu.exec(line.slice(colon + 1).trim());
    if (!match) return undefined;
    const decoded = Buffer.from(match[1]!, "base64").toString("utf8");
    const index = decoded.indexOf(":");
    return index >= 0 ? decoded.slice(index + 1) : undefined;
  }
  return undefined;
}

/**
 * The service URL of a broker request, or undefined when the path would leave the broker's base
 * path. Segments are checked after percent-decoding (`%2e%2e`, `%2f`, `%5c`) and the joined URL is
 * checked again after the URL parser normalized it.
 */
export function brokerUpstreamUrl(rule: Pick<CredentialBrokerRule, "url">, path: string): URL | undefined {
  const base = new URL(rule.url);
  const [pathname, search = ""] = path.split("?", 2) as [string, string?];
  for (const segment of pathname.split("/")) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return undefined;
    }
    if (decoded === ".." || decoded === "." || decoded.includes("/") || decoded.includes("\\")) return undefined;
  }
  const basePath = base.pathname.replace(/\/$/u, "");
  const url = new URL(base.origin);
  url.pathname = `${basePath}${pathname.startsWith("/") ? pathname : `/${pathname}`}`;
  url.search = search ? `?${search}` : "";
  if (url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`)) return undefined;
  return url;
}

function reply(client: Socket, status: number, text: string): void {
  if (client.destroyed) return;
  const body = `Orvlet credential broker: ${text}\n`;
  client.end(
    `HTTP/1.1 ${status} ${status === 404 ? "Not Found" : status === 413 ? "Payload Too Large" : status === 411 ? "Length Required" : "Bad Gateway"}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
  );
}

async function readBody(client: Socket, already: Buffer, length: number): Promise<Buffer> {
  const chunks = [already];
  let received = already.length;
  if (received >= length) return Buffer.concat(chunks).subarray(0, length);
  return new Promise((resolve, reject) => {
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      received += chunk.length;
      if (received >= length) {
        client.off("data", onData);
        client.pause();
        resolve(Buffer.concat(chunks).subarray(0, length));
      }
    };
    client.on("data", onData);
    client.once("close", () => reject(new Error("closed")));
    client.resume();
  });
}

/** Forwards one broker request. `rules` are the running command's brokers. */
export async function handleBrokerRequest(input: {
  client: Socket;
  method: string;
  headerLines: readonly string[];
  rest: Buffer;
  target: { name: string; path: string };
  rules: readonly CredentialBrokerRule[];
  signal: AbortSignal;
}): Promise<void> {
  const { client } = input;
  const rule = input.rules.find((candidate) => candidate.name === input.target.name);
  if (!rule) return reply(client, 404, `no broker named ${input.target.name} for this command.`);
  const url = brokerUpstreamUrl(rule, input.target.path);
  if (!url) return reply(client, 404, "the path may not leave the broker's base path.");
  const headers: Record<string, string> = {};
  let contentLength = 0;
  for (const line of input.headerLines) {
    const colon = line.indexOf(":");
    const name = line.slice(0, colon).trim();
    const lower = name.toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (lower === "content-length") contentLength = Number(value);
    if (lower === "transfer-encoding") return reply(client, 411, "send the request body with a Content-Length.");
    if (DROPPED_REQUEST_HEADERS.has(lower) || lower === rule.header.toLowerCase()) continue;
    headers[name] = value;
  }
  if (!Number.isInteger(contentLength) || contentLength < 0 || contentLength > MAX_BODY_BYTES) {
    return reply(client, 413, "the request body is too large.");
  }
  const secret = await secretProvider(rule.name).catch(() => undefined);
  if (!secret) return reply(client, 502, `no secret is stored for ${rule.name}.`);
  headers[rule.header] = rule.format.replace("{secret}", secret);
  const body = contentLength > 0 ? await readBody(client, input.rest, contentLength).catch(() => undefined) : Buffer.alloc(0);
  if (body === undefined || client.destroyed || input.signal.aborted) return;
  if (body.length) headers["Content-Length"] = String(body.length);

  await new Promise<void>((resolve) => {
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const upstream = send(url, { method: input.method, headers, signal: input.signal }, (response: IncomingMessage) => {
      const lines = [`HTTP/1.1 ${response.statusCode ?? 502} ${response.statusMessage ?? ""}`.trimEnd()];
      for (let index = 0; index < response.rawHeaders.length; index += 2) {
        const name = response.rawHeaders[index]!;
        if (DROPPED_RESPONSE_HEADERS.has(name.toLowerCase())) continue;
        lines.push(`${name}: ${response.rawHeaders[index + 1]}`);
      }
      lines.push("Connection: close");
      client.write(`${lines.join("\r\n")}\r\n\r\n`);
      response.pipe(client);
      response.once("end", () => resolve());
      response.once("error", () => {
        client.destroy();
        resolve();
      });
    });
    // A failure names the service, never the header or the secret.
    upstream.once("error", () => {
      reply(client, 502, `could not reach ${url.host}.`);
      resolve();
    });
    upstream.end(body);
  });
}
