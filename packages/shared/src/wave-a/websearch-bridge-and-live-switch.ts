import { BlockList, isIP } from "node:net";
import { validateHeaderName, validateHeaderValue } from "node:http";
import { z } from "zod";
import { agentLauncherModelSchema, normalizeAgentLauncherEndpoint } from "../agentLauncherEndpoint.js";
import { isLoopbackHostname } from "../preview-tunnel.js";
import { webSearchBackendIdSchema } from "../web-search.js";
import { evaluateWebDomainPolicy } from "../web-domain-policy.js";

const searchPolicy = z.object({
  localModel: z.literal(true), optedIn: z.literal(true), airGapped: z.literal(false),
  backend: webSearchBackendIdSchema,
});
const toolUseId = z.string().regex(/^[a-zA-Z0-9_-]{1,256}$/u);
const searchUse = z.object({
  type: z.enum(["tool_use", "server_tool_use"]), name: z.literal("web_search"), id: toolUseId,
  input: z.object({ query: z.string().trim().min(1).max(4096) }).strict(),
}).strict();

const domains = z.array(z.string().max(253).regex(/^(?:\*\.)?(?:[a-z0-9-]+\.)+[a-z0-9-]+$/iu)).min(1).max(100);
const searchDeclaration = z.object({
  type: z.literal("web_search_20250305"), name: z.literal("web_search"),
  max_uses: z.number().int().min(1).optional(), allowed_domains: domains.optional(), blocked_domains: domains.optional(),
}).strict().refine(d => !(d.allowed_domains && d.blocked_domains));

/** One instance per Messages request. Recheck Host policy before admitting each model tool call. */
export function localWebSearchTool(policy: unknown, declaration: unknown) {
  const initial = searchPolicy.parse(policy);
  const limits = searchDeclaration.parse(declaration);
  const seen = new Set<string>();
  const tool = { name: "web_search", description: "Search using the configured web search backend.",
    input_schema: { type: "object", properties: { query: { type: "string" } },
      required: ["query"], additionalProperties: false } } as const;
  function admit(currentPolicy: unknown, block: unknown) {
    const { backend } = searchPolicy.parse(currentPolicy);
    const use = searchUse.parse(block);
    if (backend !== initial.backend || seen.has(use.id) || seen.size >= (limits.max_uses ?? 8)) {
      throw new Error("Search backend changed, call repeated or request budget exhausted.");
    }
    seen.add(use.id);
    const input = { ...use.input, ...(limits.allowed_domains && { allowed_domains: Object.freeze([...limits.allowed_domains]) }),
      ...(limits.blocked_domains && { blocked_domains: Object.freeze([...limits.blocked_domains]) }) };
    return Object.freeze({ id: use.id, backend, name: "WebSearch" as const, input: Object.freeze(input),
      serverUse: { ...use, type: "server_tool_use" as const } });
  }
  return { tool, admit };
}

function httpUrl(raw: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("Invalid web URL."); }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Expected a credential-free HTTP URL.");
  }
  return url;
}

const searchOutput = z.object({
  query: z.string(), results: z.array(z.object({
    url: z.string().max(8192), title: z.string().max(2048).optional(),
    snippet: z.string().max(32768).optional(), pageAge: z.string().max(256).optional(),
  })).max(100),
});

type SearchRequest = ReturnType<ReturnType<typeof localWebSearchTool>["admit"]>;

export function translateWebSearchResponse(request: SearchRequest, result: { tool_use_id: string; output: unknown },
  sealLocalContent: (result: Readonly<{ url: string; title?: string; snippet?: string }>) => string) {
  if (request.id !== result.tool_use_id) throw new Error("Search result belongs to another tool call.");
  const output = searchOutput.parse(result.output);
  if (output.query !== request.input.query) throw new Error("Search query mismatch.");
  const policy = { layers: [{ scope: "project" as const, allowedDomains: [...(request.input.allowed_domains ?? [])],
    blockedDomains: [...(request.input.blocked_domains ?? [])] }] };
  const results = output.results.filter(item => evaluateWebDomainPolicy(policy, httpUrl(item.url)).allowed);
  const content = results.map(item => {
    const encrypted_content = sealLocalContent(item);
    if (typeof encrypted_content !== "string" || !encrypted_content.trim()) throw new Error("Missing locally sealed search result.");
    return { type: "web_search_result" as const, url: httpUrl(item.url).href, title: item.title ?? item.url,
      page_age: item.pageAge ?? null, encrypted_content };
  });
  return { serverResult: { type: "web_search_tool_result" as const, tool_use_id: request.id, content },
    modelResult: { type: "tool_result" as const, tool_use_id: request.id, content: JSON.stringify(results) } };
}

const blocked = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4], ["168.63.129.16", 32],
] as const) blocked.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
] as const) blocked.addSubnet(network, prefix, "ipv6");

function normalizeAddress(raw: string): string {
  if (isIP(raw) === 4) return raw;
  if (isIP(raw) !== 6 || raw.includes("%")) throw new Error("Invalid resolver address.");
  const normalized = new URL("http://[" + raw + "]").hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/u.exec(normalized);
  if (!mapped) return normalized;
  const hi = Number.parseInt(mapped[1]!, 16);
  const lo = Number.parseInt(mapped[2]!, 16);
  return [hi >>> 8, hi & 255, lo >>> 8, lo & 255].join(".");
}

function classify(address: string) {
  if (/^198\.(?:18|19)\./u.test(address)) return "fake";
  if (isIP(address) === 4) return blocked.check(address, "ipv4") ? "blocked" : "public";
  return /^[23][0-9a-f]{3}:/u.test(address) && !blocked.check(address, "ipv6") ? "public" : "blocked";
}

/** Trusted resolver/proxy observations come from the host, never from model tool input. */
export interface FakeIpMapping {
  readonly proxyId: string;
  readonly hostname: string;
  readonly fakeAddresses: readonly string[];
  readonly enforcesPublicUpstream: true;
}

export function planPageFetch(raw: string, resolution: { hostname: string; addresses: readonly string[] },
  proxy?: FakeIpMapping) {
  const url = httpUrl(raw);
  const hostname = url.hostname.replace(/^\[|\]$/gu, "").replace(/\.$/u, "").toLowerCase();
  if (hostname !== resolution.hostname.toLowerCase().replace(/\.$/u, "")) throw new Error("DNS owner mismatch.");
  const literal = isIP(hostname) > 0;
  if (!literal && (!hostname.includes(".") || hostname.length > 253 ||
    hostname.split(".").some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label)) ||
    /\.(?:localhost|local|internal|localdomain|lan|home\.arpa)$/u.test(hostname) || hostname === "home.arpa")) {
    throw new Error("A public host is required.");
  }
  const addresses = [...new Set(Array.from(resolution.addresses, normalizeAddress))];
  if (!addresses.length || (literal && (addresses.length !== 1 || addresses[0] !== normalizeAddress(hostname)))) {
    throw new Error("Unbound address resolution.");
  }
  const kinds = new Set(addresses.map(classify));
  if (kinds.size === 1 && kinds.has("public")) {
    return { kind: "direct" as const, url: url.href, pinnedAddresses: Object.freeze(addresses) };
  }
  if (!literal && kinds.size === 1 && kinds.has("fake") && proxy?.enforcesPublicUpstream === true &&
    proxy.hostname === hostname && proxy.proxyId.trim()) {
    const mapped = new Set(Array.from(proxy.fakeAddresses, normalizeAddress));
    if (mapped.size === addresses.length && addresses.every(ip => mapped.has(ip))) {
      return { kind: "proxy" as const, url: url.href, proxyId: proxy.proxyId };
    }
  }
  throw new Error("Page destination is ineligible for public egress.");
}

export interface LocalModelTarget {
  modelId: string;
  endpoint: string;
  headers: Readonly<Record<string, string>>;
}

function destination(target: Pick<LocalModelTarget, "modelId" | "endpoint">) {
  const modelId = agentLauncherModelSchema.parse(target.modelId);
  const { base } = normalizeAgentLauncherEndpoint({ baseUrl: target.endpoint, protocol: "openai-responses" },
    value => isLoopbackHostname(new URL(value).hostname));
  return { modelId, endpoint: base };
}

function snapshot(target: LocalModelTarget, revision: number) {
  const route = destination(target);
  const headers: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(z.record(z.string(), z.string()).parse(target.headers))) {
    const name = key.toLowerCase();
    try { validateHeaderName(name); validateHeaderValue(name, value); }
    catch { throw new Error("Invalid model route header."); }
    if (Object.hasOwn(headers, name) || /^(?:host|connection|content-length|transfer-encoding|upgrade|expect|te|trailer|proxy-.*)$/u.test(name)) {
      throw new Error("Ambiguous or transport-owned route header.");
    }
    headers[name] = value;
  }
  return Object.freeze({ ...route, headers: Object.freeze(headers), revision });
}

/** Host supplies a validated selection from its model catalog. Keep the returned binding for the entire turn. */
export class LiveLocalModelRoute {
  readonly alias = "orvlet-local";
  #active: ReturnType<typeof snapshot>;
  readonly #catalog: Set<string>;
  constructor(initial: LocalModelTarget, alternatives: readonly Pick<LocalModelTarget, "modelId" | "endpoint">[] = []) {
    this.#active = snapshot(initial, 0);
    this.#catalog = new Set([initial, ...alternatives].map(target => JSON.stringify(destination(target))));
  }
  beginTurn(alias: string) {
    if (alias !== this.alias) throw new Error("Unknown local model alias.");
    return this.#active;
  }
  switchTo(target: LocalModelTarget, expectedRevision: number) {
    if (expectedRevision !== this.#active.revision) throw new Error("Stale model switch.");
    const next = snapshot(target, expectedRevision + 1);
    if (!this.#catalog.has(JSON.stringify({ modelId: next.modelId, endpoint: next.endpoint }))) {
      throw new Error("Model destination is absent from the local catalog.");
    }
    this.#active = next;
    return Object.freeze({ alias: this.alias, modelId: next.modelId, revision: next.revision });
  }
}

export function claudeSessionEnvironment(env: Readonly<Record<string, string | undefined>>, localClaudeCode: boolean) {
  return localClaudeCode === true
    ? { ...env, CLAUDE_CODE_AUTO_MODE_SERVER: "0", CLAUDE_CODE_ATTRIBUTION_HEADER: "0" }
    : { ...env };
}

interface RestoreLease { readonly job: string; readonly stream: string }

/** Only the stream executor may acknowledge a phase, after its work has actually drained. */
export class PrefixRestoreQueue {
  readonly #stream: string;
  readonly #waiting: RestoreLease[] = [];
  #owner?: RestoreLease;
  #phase: "reconstruct" | "bind" = "reconstruct";
  constructor(targetStream: string) {
    if (!targetStream.trim() || targetStream.trim() !== targetStream || targetStream === "default") {
      throw new Error("An explicit target execution stream is required.");
    }
    this.#stream = targetStream;
  }
  enqueue(job: string) {
    if (!job.trim() || this.#owner?.job === job || this.#waiting.some(item => item.job === job)) {
      throw new Error("Invalid or duplicate restore job.");
    }
    const lease = Object.freeze({ job, stream: this.#stream });
    this.#waiting.push(lease);
    return lease;
  }
  acquire(stream: string) {
    if (stream !== this.#stream) throw new Error("Wrong restore stream.");
    if (this.#owner) return undefined;
    this.#owner = this.#waiting.shift();
    this.#phase = "reconstruct";
    return this.#owner;
  }
  acknowledge(lease: RestoreLease, stream: string, phase: "reconstruct" | "bind") {
    if (!this.#owner || this.#owner !== lease || stream !== this.#stream || this.#phase !== phase) {
      throw new Error("Stale or out-of-order prefix restore.");
    }
    if (phase === "bind") this.#owner = undefined;
    else this.#phase = "bind";
  }
  cancelAfterDrain(lease: RestoreLease) {
    if (this.#owner === lease) { this.#owner = undefined; return true; }
    const index = this.#waiting.indexOf(lease);
    if (index < 0) return false;
    this.#waiting.splice(index, 1);
    return true;
  }
}
