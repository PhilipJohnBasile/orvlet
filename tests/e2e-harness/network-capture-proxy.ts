// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Loopback-only HTTP/HTTPS MITM capture proxy with deep secret redaction, chunk-level SSE
// timelines ({ delayMs, chunk }[]), and deterministic SHA-256 fixture drift hashing (row 3323).
import { execFile } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, randomUUID, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { rootCertificates, TLSSocket } from "node:tls";
import { promisify } from "node:util";

import { redactHeaders, redactJsonValue, redactSseTimeline, redactTextSecrets, type SseChunkTimelineEntry } from "./capture-redaction.ts";

export { REDACTION_PLACEHOLDER, redactHeaders, redactJsonValue, redactSseTimeline, redactTextSecrets, type SseChunkTimelineEntry } from "./capture-redaction.ts";

const execFileAsync = promisify(execFile);

export const DEFAULT_CAPTURE_NO_PROXY = "localhost,127.0.0.1,::1";
export const LOCAL_CAPTURE_TRACE_HEADER = "x-orvlet-trace-id";

const HOP_REQ = new Set(["host", "connection", "proxy-connection", "proxy-authorization", "keep-alive", "transfer-encoding", "upgrade"]);
const HOP_RES = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export interface CapturedSseEvent { sequence: number; offsetMs: number; byteLength: number; event?: string; data?: string; text: string; partial?: boolean }
export interface NetworkCaptureRedirect { host: string; pathPrefix?: string; targetUrl: string }
export interface CapturedWireRequest {
  id: string; contentHash: string; method: string; protocol: "http" | "https"; host: string; path: string; url: string;
  traceId?: string; requestHeaders: Record<string, string>; requestBodyBytes: number; requestJson?: unknown; requestTextPreview?: string;
  responseHeaders: Record<string, string>; responseBodyBytes: number; responseTextPreview?: string;
  responseChunkTimeline?: SseChunkTimelineEntry[]; responseEvents?: CapturedSseEvent[];
  statusCode?: number; statusMessage?: string; status: "pending" | "complete" | "error"; error?: string;
  startedAt: string; completedAt?: string; durationMs?: number;
  replay?: { fixtureId?: string; closeMode?: "end" | "destroy" | "error" };
}
export interface NetworkCaptureArtifact {
  version: 1; generatedAt: string; fixtureHash: string;
  proxy: { host: "127.0.0.1"; port: number; proxyUrl: string; caCertPath?: string };
  records: CapturedWireRequest[];
}
export interface NetworkCaptureProxyOptions {
  artifactPath?: string; caDir?: string; enableTlsMitm?: boolean; host?: string; port?: number;
  allowUpstreamHosts?: readonly string[]; requestRedirects?: readonly NetworkCaptureRedirect[];
  rejectUnauthorizedUpstream?: boolean; maxBodyBytes?: number;
}
export interface NetworkCaptureProxy {
  readonly host: "127.0.0.1"; readonly port: number; readonly proxyUrl: string; readonly artifactPath?: string;
  readonly caCertPath?: string; readonly caBundlePath?: string; readonly env: Readonly<Record<string, string>>;
  readonly refusedHosts: readonly string[];
  getRecords(): CapturedWireRequest[];
  getArtifact(): NetworkCaptureArtifact;
  flush(): Promise<void>;
  stop(): Promise<void>;
}

export function assertLoopbackHost(host: string): "127.0.0.1" {
  if (host !== "127.0.0.1") throw new Error(`Capture/replay server must bind strictly to 127.0.0.1 (received "${host}").`);
  return "127.0.0.1";
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonicalize(v)]));
}

export function computeRecordDigest(record: Omit<CapturedWireRequest, "contentHash"> | CapturedWireRequest): string {
  const keep = (h: Record<string, string>, drop: readonly string[]) =>
    Object.fromEntries(Object.entries(h).filter(([k]) => !drop.includes(k)).sort(([a], [b]) => a.localeCompare(b)));
  const payload = canonicalize({
    method: record.method, path: record.path,
    requestHeaders: keep(record.requestHeaders, ["host", "content-length", "date"]),
    requestJson: record.requestJson ?? null,
    requestTextPreview: record.requestJson === undefined ? (record.requestTextPreview ?? null) : null,
    statusCode: record.statusCode ?? null,
    responseHeaders: keep(record.responseHeaders, ["date", "content-length"]),
    responseChunks: record.responseChunkTimeline?.map((e) => e.chunk) ?? null,
    responseTextPreview: record.responseChunkTimeline?.length ? null : (record.responseTextPreview ?? null),
    replayFixtureId: record.replay?.fixtureId ?? null,
  });
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function computeFixtureDigest(records: readonly CapturedWireRequest[]): string {
  return createHash("sha256").update(JSON.stringify(records.map((r) => computeRecordDigest(r)))).digest("hex");
}

export function parseSseEvents(text: string): CapturedSseEvent[] {
  const events: CapturedSseEvent[] = [];
  let rest = text;
  while (rest.length > 0) {
    let best = -1;
    for (const sep of ["\r\n\r\n", "\n\n", "\r\r"]) {
      const idx = rest.indexOf(sep);
      if (idx >= 0 && (best < 0 || idx + sep.length < best)) best = idx + sep.length;
    }
    const segment = best >= 0 ? rest.slice(0, best) : rest;
    rest = best >= 0 ? rest.slice(best) : "";
    if (!segment.trim()) continue;
    let eventName: string | undefined;
    const dataLines: string[] = [];
    for (const line of segment.split(/\r?\n|\r/)) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    events.push({
      sequence: events.length, offsetMs: 0, byteLength: Buffer.byteLength(segment, "utf8"), text: segment,
      ...(eventName ? { event: eventName } : {}), ...(dataLines.length ? { data: dataLines.join("\n") } : {}), ...(best < 0 ? { partial: true } : {}),
    });
  }
  return events;
}

export async function writeJsonFileAtomically(filePath: string, value: unknown): Promise<void> {
  const resolved = resolve(filePath);
  await mkdir(dirname(resolved), { recursive: true });
  const tempPath = `${resolved}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    await rename(tempPath, resolved);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function validateLeafCertificatePair(certPath: string, keyPath: string, now = new Date()): Promise<boolean> {
  try {
    const [certPem, keyPem] = await Promise.all([readFile(certPath, "utf8"), readFile(keyPath)]);
    const x509 = new X509Certificate(certPem);
    const certSpki = x509.publicKey.export({ format: "der", type: "spki" });
    const keySpki = createPublicKey(createPrivateKey(keyPem)).export({ format: "der", type: "spki" });
    return Date.parse(x509.validFrom) <= now.getTime() && Date.parse(x509.validTo) > now.getTime() && certSpki.equals(keySpki);
  } catch {
    return false;
  }
}

interface CaMaterial { caDir: string; caCertPath: string; caKeyPath: string; caBundlePath: string; ownedTempDir: boolean }

async function ensureCaMaterial(requestedCaDir?: string): Promise<CaMaterial> {
  const ownedTempDir = !requestedCaDir;
  const caDir = requestedCaDir ? resolve(requestedCaDir) : await mkdtemp(join(tmpdir(), "orvlet-e2e-ca-"));
  await mkdir(caDir, { recursive: true });
  const caKeyPath = join(caDir, "ca.key");
  const caCertPath = join(caDir, "ca.pem");
  if (!(await validateLeafCertificatePair(caCertPath, caKeyPath))) {
    const caConf = join(caDir, "ca.cnf");
    await writeFile(caConf, "[req]\ndistinguished_name=dn\nx509_extensions=v3_ca\nprompt=no\n[dn]\nCN=Orvlet E2E Local Capture CA\n[v3_ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n");
    await execFileAsync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "2", "-keyout", caKeyPath, "-out", caCertPath, "-config", caConf]);
  }
  const caBundlePath = join(caDir, "ca-bundle.pem");
  const caPem = await readFile(caCertPath, "utf8");
  await writeFile(caBundlePath, `${[...rootCertificates, caPem].map((c) => c.trim()).join("\n")}\n`, "utf8");
  return { caDir, caCertPath, caKeyPath, caBundlePath, ownedTempDir };
}

async function ensureLeafCert(ca: CaMaterial, hostname: string): Promise<{ key: Buffer; cert: Buffer }> {
  const safe = hostname.replace(/[^a-zA-Z0-9.-]/g, "_");
  const leafKey = join(ca.caDir, `leaf-${safe}.key`);
  const leafCert = join(ca.caDir, `leaf-${safe}.pem`);
  if (!(await validateLeafCertificatePair(leafCert, leafKey))) {
    const csr = join(ca.caDir, `leaf-${safe}.csr`);
    const ext = join(ca.caDir, `leaf-${safe}.ext`);
    const san = /^\d+\.\d+\.\d+\.\d+$/.test(hostname) ? `IP:${hostname}` : `DNS:${hostname}`;
    await writeFile(ext, `subjectAltName=${san}\nbasicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n`);
    await execFileAsync("openssl", ["req", "-newkey", "rsa:2048", "-nodes", "-sha256", "-keyout", leafKey, "-out", csr, "-subj", `/CN=${hostname}`]);
    await execFileAsync("openssl", ["x509", "-req", "-sha256", "-days", "2", "-in", csr, "-CA", ca.caCertPath, "-CAkey", ca.caKeyPath, "-CAcreateserial", "-out", leafCert, "-extfile", ext]);
  }
  return { key: await readFile(leafKey), cert: await readFile(leafCert) };
}

function buildProxyEnv(proxyUrl: string, ca?: CaMaterial): Record<string, string> {
  return {
    HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, ALL_PROXY: proxyUrl, NO_PROXY: DEFAULT_CAPTURE_NO_PROXY,
    http_proxy: proxyUrl, https_proxy: proxyUrl, all_proxy: proxyUrl, no_proxy: DEFAULT_CAPTURE_NO_PROXY,
    ORVLET_HTTP_PROXY: proxyUrl, ORVLET_NO_PROXY: DEFAULT_CAPTURE_NO_PROXY,
    ...(ca ? { ORVLET_AGENT_CA_CERT: ca.caCertPath, NODE_EXTRA_CA_CERTS: ca.caBundlePath, SSL_CERT_FILE: ca.caBundlePath, CURL_CA_BUNDLE: ca.caBundlePath, REQUESTS_CA_BUNDLE: ca.caBundlePath } : {}),
  };
}

function parseRedactedJson(text: string): unknown {
  if (!text.trim()) return undefined;
  try { return redactJsonValue(JSON.parse(text)); } catch { return undefined; }
}

export async function startNetworkCaptureProxy(options: NetworkCaptureProxyOptions = {}): Promise<NetworkCaptureProxy> {
  const host = assertLoopbackHost(options.host ?? "127.0.0.1");
  const requestedPort = options.port ?? 0;
  const maxBodyBytes = options.maxBodyBytes ?? 4 * 1024 * 1024;
  const artifactPath = options.artifactPath ? resolve(options.artifactPath) : undefined;
  const ca = (options.enableTlsMitm ?? true) ? await ensureCaMaterial(options.caDir) : undefined;
  const leafCache = new Map<string, Promise<{ key: Buffer; cert: Buffer }>>();
  const allowSet = new Set<string>([...(options.allowUpstreamHosts ?? []).map((h) => h.toLowerCase()), ...(options.requestRedirects ?? []).map((r) => r.host.toLowerCase())]);
  const isAllowed = (hostname: string) => LOOPBACK_HOSTS.has(hostname.toLowerCase()) || allowSet.has(hostname.toLowerCase());
  const records: CapturedWireRequest[] = [];
  const refusedHosts: string[] = [];
  let port = requestedPort;
  let proxyUrl = `http://${host}:${port}`;
  let writeChain = Promise.resolve();

  const buildArtifact = (): NetworkCaptureArtifact => ({
    version: 1, generatedAt: new Date().toISOString(), fixtureHash: computeFixtureDigest(records),
    proxy: { host, port, proxyUrl, ...(ca ? { caCertPath: ca.caCertPath } : {}) },
    records: records.map((entry) => ({ ...entry })),
  });
  const persist = () => { if (artifactPath) writeChain = writeChain.catch(() => undefined).then(() => writeJsonFileAtomically(artifactPath, buildArtifact())); };

  async function forwardRequest(req: IncomingMessage, res: ServerResponse, isTls: boolean): Promise<void> {
    const rawUrl = req.url ?? "/";
    const requestedUrl = /^https?:\/\//i.test(rawUrl)
      ? new URL(rawUrl)
      : new URL(rawUrl.startsWith("/") ? rawUrl : `/${rawUrl}`, `${isTls ? "https" : "http"}://${String(req.headers.host ?? "127.0.0.1")}`);
    if (!isAllowed(requestedUrl.hostname)) {
      refusedHosts.push(requestedUrl.host);
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      res.end(`Refused non-allowlisted upstream host: ${requestedUrl.host}\n`);
      return;
    }
    const redirect = options.requestRedirects?.find((r) => r.host.toLowerCase() === requestedUrl.hostname.toLowerCase() && (!r.pathPrefix || requestedUrl.pathname.startsWith(r.pathPrefix)));
    const upstreamUrl = redirect ? new URL(`${requestedUrl.pathname}${requestedUrl.search}`, redirect.targetUrl) : requestedUrl;
    const reqChunks: Buffer[] = [];
    for await (const chunk of req) reqChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const reqBuf = Buffer.concat(reqChunks);
    const reqText = reqBuf.subarray(0, maxBodyBytes).toString("utf8");
    const reqJson = parseRedactedJson(reqText);
    const traceHeader = req.headers[LOCAL_CAPTURE_TRACE_HEADER];
    const startedAtMs = Date.now();
    const record: CapturedWireRequest = {
      id: randomUUID(), contentHash: "", method: req.method ?? "GET", protocol: isTls ? "https" : "http",
      host: requestedUrl.host, path: `${requestedUrl.pathname}${requestedUrl.search}`, url: requestedUrl.toString(),
      ...(typeof traceHeader === "string" ? { traceId: traceHeader } : {}),
      requestHeaders: redactHeaders(req.headers), requestBodyBytes: reqBuf.length,
      ...(reqJson !== undefined ? { requestJson: reqJson } : reqText ? { requestTextPreview: redactTextSecrets(reqText) } : {}),
      responseHeaders: {}, responseBodyBytes: 0, status: "pending", startedAt: new Date(startedAtMs).toISOString(),
    };
    const forwardHeaders: Record<string, string | string[]> = { host: upstreamUrl.host };
    for (const [name, value] of Object.entries(req.headers as IncomingHttpHeaders)) {
      const lower = name.toLowerCase();
      if (value !== undefined && !HOP_REQ.has(lower) && lower !== LOCAL_CAPTURE_TRACE_HEADER) forwardHeaders[lower] = value;
    }
    if (reqBuf.length > 0) forwardHeaders["content-length"] = String(reqBuf.length);

    const rawTimeline: SseChunkTimelineEntry[] = [];
    const decoder = new StringDecoder("utf8");
    try {
      const send = upstreamUrl.protocol === "https:" ? httpsRequest : httpRequest;
      const upstreamRes = await new Promise<IncomingMessage>((ok, fail) => {
        const out = send({
          protocol: upstreamUrl.protocol, hostname: upstreamUrl.hostname,
          port: upstreamUrl.port || (upstreamUrl.protocol === "https:" ? 443 : 80),
          method: req.method, path: `${upstreamUrl.pathname}${upstreamUrl.search}`, headers: forwardHeaders,
          ...(upstreamUrl.protocol === "https:" && options.rejectUnauthorizedUpstream === false ? { rejectUnauthorized: false } : {}),
        }, ok);
        out.once("error", fail);
        out.end(reqBuf);
      });
      const clientHeaders: Record<string, string | string[]> = {};
      for (const [name, value] of Object.entries(upstreamRes.headers)) {
        if (value !== undefined && !HOP_RES.has(name.toLowerCase())) clientHeaders[name] = value;
      }
      record.statusCode = upstreamRes.statusCode ?? 502;
      record.statusMessage = upstreamRes.statusMessage;
      record.responseHeaders = redactHeaders(upstreamRes.headers);
      const isSse = (record.responseHeaders["content-type"] ?? "").toLowerCase().includes("text/event-stream");
      res.writeHead(record.statusCode, upstreamRes.statusMessage, clientHeaders);

      const resBufs: Buffer[] = [];
      let capturedBytes = 0;
      let lastChunkMs = Date.now();
      for await (const rawChunk of upstreamRes) {
        const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        const nowMs = Date.now();
        record.responseBodyBytes += buf.length;
        if (capturedBytes < maxBodyBytes) { const slice = buf.subarray(0, maxBodyBytes - capturedBytes); resBufs.push(slice); capturedBytes += slice.length; }
        if (isSse) {
          rawTimeline.push({ delayMs: Math.max(0, nowMs - lastChunkMs), offsetMs: Math.max(0, nowMs - startedAtMs), byteLength: buf.length, chunk: decoder.write(buf) });
        }
        lastChunkMs = nowMs;
        res.write(buf);
      }
      res.end();
      const rawResText = Buffer.concat(resBufs).toString("utf8");
      const redactedResJson = parseRedactedJson(rawResText);
      record.responseTextPreview = redactedResJson !== undefined ? JSON.stringify(redactedResJson) : redactTextSecrets(rawResText);
      if (isSse) record.responseEvents = parseSseEvents(redactTextSecrets(rawResText));
      record.status = "complete";
    } catch (error) {
      record.status = "error";
      record.error = error instanceof Error ? error.message : String(error);
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
      if (!res.writableEnded) res.end(JSON.stringify({ error: { message: record.error } }));
    }
    if (rawTimeline.length) {
      rawTimeline.at(-1)!.chunk += decoder.end();
      record.responseChunkTimeline = redactSseTimeline(rawTimeline);
    }
    record.completedAt = new Date().toISOString();
    record.durationMs = Math.max(0, Date.now() - startedAtMs);
    record.contentHash = computeRecordDigest(record);
    records.push(record);
    persist();
  }

  const tlsInner: Server = createServer((req, res) => void forwardRequest(req, res, true));
  const proxyServer: Server = createServer((req, res) => void forwardRequest(req, res, false));
  proxyServer.on("connect", (req, clientSocket, head) => {
    const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(String(req.url ?? "").trim());
    const targetName = match?.[1] ?? "";
    const targetPort = match?.[2] ?? "443";
    if (!ca || !targetName || !isAllowed(targetName)) {
      refusedHosts.push(`${targetName}:${targetPort}`);
      clientSocket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const certPromise = leafCache.get(targetName) ?? ensureLeafCert(ca, targetName);
    leafCache.set(targetName, certPromise);
    void certPromise
      .then(({ key, cert }) => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) clientSocket.unshift(head);
        const tlsSocket = new TLSSocket(clientSocket, { isServer: true, key, cert, ALPNProtocols: ["http/1.1"] });
        tlsSocket.on("error", () => tlsSocket.destroy());
        tlsInner.emit("connection", tlsSocket);
      })
      .catch(() => clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"));
  });

  proxyServer.listen(requestedPort, host);
  await once(proxyServer, "listening");
  const address = proxyServer.address() as AddressInfo | null;
  if (!address) throw new Error("Network capture proxy did not expose a loopback TCP address.");
  port = address.port;
  proxyUrl = `http://${host}:${port}`;
  persist();
  await writeChain;

  return {
    host, port, proxyUrl, artifactPath, caCertPath: ca?.caCertPath, caBundlePath: ca?.caBundlePath,
    env: Object.freeze(buildProxyEnv(proxyUrl, ca)), refusedHosts,
    getRecords: () => records.map((entry) => ({ ...entry })),
    getArtifact: buildArtifact,
    flush: () => writeChain,
    async stop() {
      proxyServer.closeAllConnections();
      tlsInner.closeAllConnections();
      await Promise.all([new Promise<void>((d) => proxyServer.close(() => d())), new Promise<void>((d) => tlsInner.close(() => d()))]);
      persist();
      await writeChain;
      if (ca?.ownedTempDir) await rm(ca.caDir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}
