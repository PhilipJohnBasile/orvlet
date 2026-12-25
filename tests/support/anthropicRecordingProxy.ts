// A recording HTTPS proxy for acceptance runs of the built agent against Anthropic Messages
// (ledger row 1387). The agent reaches it through its own proxy and custom-CA settings
// (`ORVLET_HTTP_PROXY`, `ORVLET_AGENT_CA_CERT`; specs/provider-neutral-models.md network policy), as
// it would a company proxy. The proxy accepts CONNECT only to api.anthropic.com:443, terminates TLS
// with a throwaway certificate signed by a throwaway CA (made with `openssl` in a temporary
// directory and deleted on close), records a credential-free summary of each request and response,
// and forwards the request unchanged to `upstream`: the real https://api.anthropic.com for a live
// run, or a local fixture server for a rehearsal. Every other host is refused and listed.
// Nothing here changes what the agent sends; it only observes it.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TLSSocket } from "node:tls";
import { promisify } from "node:util";

type Json = Record<string, unknown>;
const run = promisify(execFile);
const HOST = "api.anthropic.com";
/** Response bodies above this size are forwarded but not parsed for the summary. */
const MAX_RECORDED_BODY = 4 * 1024 * 1024;

export interface ProxyTransformation {
  type?: string;
  path?: string;
  reason?: string;
}

export interface ProxyRecord {
  method: string;
  path: string;
  status: number;
  requestId: string | null;
  /** True when the agent sent `x-api-key` or `authorization`; the value is never recorded. */
  credentialHeaderSent: boolean;
  betas: string;
  model: unknown;
  stream: boolean;
  toolNames: string[];
  toolChoice: unknown;
  thinking: unknown;
  outputConfig: unknown;
  /** sha256 prefixes of `system` and `tools`, to show whether the prompt prefix changed. */
  systemDigest: string;
  toolsDigest: string;
  messageRoles: string[];
  /** sha256 prefix of each message (cache markers ignored), to show where the history changed. */
  messageDigests: string[];
  /** `messages.<i>.content.<j>` of every thinking or redacted_thinking block the agent sent. */
  thinkingPaths: string[];
  /** Content block types of the reply, in order (`thinking`, `text`, `tool_use`, …). */
  replyBlocks: string[];
  /** `input_transformations` from the response (message_start, final message_delta or top level). */
  inputTransformations: ProxyTransformation[] | null;
  usage: Json | null;
  error?: string;
}

export interface RecordingProxy {
  /** `http://127.0.0.1:<port>` for `ORVLET_HTTP_PROXY`. */
  readonly url: string;
  /** PEM file of the throwaway CA for `ORVLET_AGENT_CA_CERT`. */
  readonly caFile: string;
  readonly records: ProxyRecord[];
  /** CONNECT targets and plain-HTTP requests that were refused. */
  readonly refused: string[];
  /** Number of requests still being forwarded. */
  inFlight(): number;
  close(): Promise<void>;
}

function withoutCacheMarkers(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutCacheMarkers);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Json).filter(([key]) => key !== "cache_control").map(([key, entry]) => [key, withoutCacheMarkers(entry)]));
  }
  return value;
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(withoutCacheMarkers(value) ?? null)).digest("hex").slice(0, 16);
}

async function makeCertificates(dir: string) {
  const caKey = join(dir, "ca.key");
  const caFile = join(dir, "ca.pem");
  const leafKey = join(dir, "leaf.key");
  const leafCsr = join(dir, "leaf.csr");
  const leafFile = join(dir, "leaf.pem");
  const caConf = join(dir, "ca.cnf");
  const leafExt = join(dir, "leaf.ext");
  await writeFile(caConf, [
    "[req]", "distinguished_name=dn", "x509_extensions=v3_ca", "prompt=no",
    "[dn]", "CN=Orvlet row 1387 recording proxy (throwaway test CA)",
    "[v3_ca]", "basicConstraints=critical,CA:TRUE", "keyUsage=critical,keyCertSign,cRLSign", "subjectKeyIdentifier=hash", "",
  ].join("\n"));
  await writeFile(leafExt, [
    `subjectAltName=DNS:${HOST}`, "basicConstraints=CA:FALSE", "keyUsage=critical,digitalSignature,keyEncipherment",
    "extendedKeyUsage=serverAuth", "",
  ].join("\n"));
  await run("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "2", "-keyout", caKey, "-out", caFile, "-config", caConf]);
  await run("openssl", ["req", "-newkey", "rsa:2048", "-nodes", "-sha256", "-keyout", leafKey, "-out", leafCsr, "-subj", `/CN=${HOST}`]);
  await run("openssl", ["x509", "-req", "-sha256", "-days", "2", "-in", leafCsr, "-CA", caFile, "-CAkey", caKey, "-CAcreateserial", "-out", leafFile, "-extfile", leafExt]);
  return { caFile, key: await readFile(leafKey), cert: await readFile(leafFile) };
}

function thinkingPaths(body: Json | undefined): string[] {
  const paths: string[] = [];
  const messages = (body?.messages as Array<{ role: string; content: unknown }> | undefined) ?? [];
  messages.forEach((message, i) => {
    if (message.role !== "assistant" || !Array.isArray(message.content)) return;
    (message.content as Json[]).forEach((block, j) => {
      if (block.type === "thinking" || block.type === "redacted_thinking") paths.push(`messages.${i}.content.${j}`);
    });
  });
  return paths;
}

/** Reads `input_transformations`, reply block types and usage from a JSON or SSE response body. */
export function summarizeAnthropicResponse(text: string, contentType: string): Pick<ProxyRecord, "inputTransformations" | "replyBlocks" | "usage"> {
  const summary: Pick<ProxyRecord, "inputTransformations" | "replyBlocks" | "usage"> = { inputTransformations: null, replyBlocks: [], usage: null };
  const take = (value: unknown) => {
    if (!Array.isArray(value)) return;
    summary.inputTransformations = [...(summary.inputTransformations ?? []), ...(value as ProxyTransformation[])];
  };
  if (!contentType.includes("event-stream")) {
    try {
      const body = JSON.parse(text) as Json;
      take(body.input_transformations);
      summary.replyBlocks = ((body.content as Json[] | undefined) ?? []).map((block) => String(block.type));
      summary.usage = (body.usage as Json | undefined) ?? null;
    } catch {
      // Not JSON: nothing to summarize.
    }
    return summary;
  }
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    let event: Json;
    try {
      event = JSON.parse(line.slice(5).trim()) as Json;
    } catch {
      continue;
    }
    if (event.type === "message_start") {
      const message = (event.message as Json | undefined) ?? {};
      take(message.input_transformations);
      summary.usage = (message.usage as Json | undefined) ?? summary.usage;
    } else if (event.type === "message_delta") {
      take(event.input_transformations);
      take((event.delta as Json | undefined)?.input_transformations);
      if (event.usage) summary.usage = { ...summary.usage, ...(event.usage as Json) };
    } else if (event.type === "content_block_start") {
      summary.replyBlocks.push(String((event.content_block as Json | undefined)?.type));
    }
  }
  return summary;
}

export async function startRecordingProxy(options: { upstream: string }): Promise<RecordingProxy> {
  const upstream = new URL(options.upstream);
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row1387-proxy-"));
  const { caFile, key, cert } = await makeCertificates(dir);
  const records: ProxyRecord[] = [];
  const refused: string[] = [];
  let inFlight = 0;

  async function forward(req: IncomingMessage, res: ServerResponse) {
    inFlight += 1;
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks);
      let body: Json | undefined;
      try {
        body = raw.length ? (JSON.parse(raw.toString("utf8")) as Json) : undefined;
      } catch {
        body = undefined;
      }
      const headers: Record<string, string | string[]> = {};
      for (const [name, value] of Object.entries(req.headers)) {
        if (value === undefined || ["host", "connection", "proxy-connection", "proxy-authorization", "accept-encoding", "content-length"].includes(name)) continue;
        headers[name] = value;
      }
      // Uncompressed answers, so the summary can read them; everything else is passed unchanged.
      headers["accept-encoding"] = "identity";
      if (raw.length) headers["content-length"] = String(raw.length);
      const send = upstream.protocol === "https:" ? httpsRequest : httpRequest;
      const answer = await new Promise<IncomingMessage>((resolve, reject) => {
        const outgoing = send({ protocol: upstream.protocol, hostname: upstream.hostname, port: upstream.port || undefined, method: req.method, path: req.url, headers }, resolve);
        outgoing.once("error", reject);
        outgoing.end(raw);
      });
      const responseHeaders: Record<string, string | string[]> = {};
      for (const [name, value] of Object.entries(answer.headers)) {
        if (value !== undefined && !["connection", "transfer-encoding", "keep-alive"].includes(name)) responseHeaders[name] = value;
      }
      res.writeHead(answer.statusCode ?? 502, responseHeaders);
      const received: Buffer[] = [];
      let size = 0;
      for await (const chunk of answer) {
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        if (size <= MAX_RECORDED_BODY) received.push(bytes);
        res.write(bytes);
      }
      res.end();
      const text = Buffer.concat(received).toString("utf8");
      const status = answer.statusCode ?? 0;
      const record: ProxyRecord = {
        method: String(req.method),
        path: String(req.url),
        status,
        requestId: (answer.headers["request-id"] as string | undefined) ?? null,
        credentialHeaderSent: Boolean(req.headers["x-api-key"] || req.headers.authorization),
        betas: String(req.headers["anthropic-beta"] ?? ""),
        model: body?.model,
        stream: body?.stream === true,
        toolNames: ((body?.tools as Json[] | undefined) ?? []).map((tool) => String(tool.name)),
        toolChoice: body?.tool_choice,
        thinking: body?.thinking,
        outputConfig: body?.output_config,
        systemDigest: digest(body?.system),
        toolsDigest: digest(body?.tools),
        messageRoles: ((body?.messages as Json[] | undefined) ?? []).map((message) => String(message.role)),
        messageDigests: ((body?.messages as Json[] | undefined) ?? []).map((message) => digest(message)),
        thinkingPaths: thinkingPaths(body),
        ...summarizeAnthropicResponse(text, String(answer.headers["content-type"] ?? "")),
      };
      if (status < 200 || status >= 300) record.error = text.slice(0, 600);
      records.push(record);
    } catch (error) {
      records.push({
        method: String(req.method), path: String(req.url), status: 0, requestId: null, credentialHeaderSent: false, betas: "", model: undefined, stream: false,
        toolNames: [], toolChoice: undefined, thinking: undefined, outputConfig: undefined, systemDigest: "", toolsDigest: "", messageRoles: [], messageDigests: [], thinkingPaths: [],
        replyBlocks: [], inputTransformations: null, usage: null, error: `proxy forwarding failed: ${error instanceof Error ? error.message : String(error)}`,
      });
      if (!res.headersSent) res.writeHead(502);
      res.end();
    } finally {
      inFlight -= 1;
    }
  }

  const inner = createServer((req, res) => void forward(req, res));
  const proxy = createServer((req, res) => {
    refused.push(`${String(req.method)} ${String(req.url)}`);
    res.writeHead(403, { "content-type": "text/plain" });
    res.end("Only CONNECT to api.anthropic.com:443 is allowed by this test proxy.\n");
  });
  proxy.on("connect", (req: IncomingMessage, socket, head: Buffer) => {
    if (req.url !== `${HOST}:443`) {
      refused.push(`CONNECT ${String(req.url)}`);
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) socket.unshift(head);
    const secure = new TLSSocket(socket, { isServer: true, key, cert, ALPNProtocols: ["http/1.1"] });
    secure.on("error", () => secure.destroy());
    inner.emit("connection", secure);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("The recording proxy has no TCP address.");
  return {
    url: `http://127.0.0.1:${address.port}`,
    caFile,
    records,
    refused,
    inFlight: () => inFlight,
    async close() {
      proxy.closeAllConnections();
      inner.closeAllConnections();
      await Promise.all([new Promise<void>((done) => proxy.close(() => done())), new Promise<void>((done) => inner.close(() => done()))]);
      await rm(dir, { recursive: true, force: true });
    },
  };
}
