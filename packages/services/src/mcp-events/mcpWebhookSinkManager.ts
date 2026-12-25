import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import {
  MilestoneRequestError,
  type MilestoneFilter,
  type MilestoneGrant,
  type MilestoneRead,
  type MilestoneSource,
  type MilestoneSubscribe,
  type MilestoneSubscribeResult,
  type MilestoneUnsubscribe,
  type MilestoneWebhookApproval,
  type MilestoneWebhookSinks,
} from "@orvlet/shared/mcp-events-publisher";
import { createServiceLogger } from "../logger/serviceLogger.js";

const log = createServiceLogger("mcp-events");
const MAX_LEASE_MS = 60 * 60_000;
const MIN_LEASE_MS = 60_000;
const APPROVAL_MS = 5 * 60_000;
const MAX_SINKS = 32;
const MAX_PENDING = 32;
const REQUEST_TIMEOUT_MS = 5000;
const BLOCKED_V4 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) BLOCKED_V4.addSubnet(address, prefix, "ipv4");
const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet("2000::", 3, "ipv6");
const BLOCKED_V6 = new BlockList();
for (const [address, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  BLOCKED_V6.addSubnet(address, prefix, "ipv6");
}

function publicAddress(address: string): boolean {
  const family = isIP(address);
  return family === 4
    ? !BLOCKED_V4.check(address, "ipv4")
    : family === 6 && GLOBAL_V6.check(address, "ipv6") && !BLOCKED_V6.check(address, "ipv6");
}

function hostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/gu, "");
}

interface WebhookOptions {
  now?: () => number;
  testLoopbackOrigin?: string;
  resolveAddresses?: (host: string) => Promise<readonly LookupAddress[]>;
}

function isTestLoopback(url: URL, origin?: string): boolean {
  const host = hostname(url);
  return url.origin === origin && url.protocol === "http:" && (host === "127.0.0.1" || host === "::1");
}

function parseCallback(raw: string, testOrigin?: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new MilestoneRequestError(-32602, "Invalid webhook callback URL.");
  }
  const host = hostname(url);
  const testLoopback = isTestLoopback(url, testOrigin);
  const localName = /(?:^|\.)(?:localhost|local|internal)\.?$/iu.test(host) || (!host.includes(".") && isIP(host) === 0);
  if (url.username || url.password || url.href.includes("#") || (!testLoopback &&
      (url.protocol !== "https:" || localName || (isIP(host) !== 0 && !publicAddress(host))))) {
    throw new MilestoneRequestError(-32602, "Webhook callbacks require a public HTTPS destination without credentials or a fragment.");
  }
  return url;
}

function secretBytes(value: string): Buffer {
  if (/^whsec_[A-Za-z0-9+/]+={0,2}$/u.test(value)) {
    const encoded = value.slice(6);
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.length >= 24 && bytes.length <= 64 && bytes.toString("base64") === encoded) return bytes;
  }
  throw new MilestoneRequestError(-32602, "Invalid Standard Webhooks signing secret.");
}

function canonicalFilter(filter: MilestoneFilter = {}): MilestoneFilter {
  return Object.fromEntries(Object.entries(filter)
    .filter(([, value]) => value !== false && value !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, value]) => [name, Array.isArray(value) ? [...new Set(value)].sort() : value]));
}

function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

async function post(url: URL, body: object, id: string, sink: Sink, signal: AbortSignal, now: number, options: WebhookOptions): Promise<string> {
  const active = AbortSignal.any([sink.signal, signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
  active.throwIfAborted();
  const host = hostname(url);
  const literal = isIP(host);
  const addresses = literal ? [{ address: host, family: literal }]
    : await withAbort(options.resolveAddresses?.(host) ?? lookup(host, { all: true }), active);
  const loopback = isTestLoopback(url, options.testLoopbackOrigin);
  if (addresses.length === 0 || addresses.some(({ address, family }) =>
    family !== isIP(address) || (!loopback && !publicAddress(address)))) {
    throw new MilestoneRequestError(-32027, "The webhook callback resolved outside public address space.", { reason: "connection_refused" });
  }
  // Copy the checked address. Node may ask for one address or a list during connection setup.
  const { address, family } = addresses[0]!;
  const pinLookup: LookupFunction = (_name, lookupOptions, callback) => {
    if (lookupOptions.all) callback(null, [{ address, family }]);
    else callback(null, address, family);
  };
  active.throwIfAborted();
  const payload = JSON.stringify(body);
  const timestamp = Math.floor(now / 1000).toString();
  const signature = createHmac("sha256", sink.secret).update(`${id}.${timestamp}.${payload}`).digest("base64");
  return new Promise((resolve, reject) => {
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const req = send(url, {
      method: "POST",
      lookup: pinLookup,
      ...(!literal && url.protocol === "https:" ? { servername: host } : {}),
      agent: false,
      rejectUnauthorized: true,
      signal: active,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
        "Webhook-Id": id,
        "Webhook-Timestamp": timestamp,
        "Webhook-Signature": `v1,${signature}`,
        "X-MCP-Subscription-Id": sink.id,
      },
    }, (res) => {
      res.once("error", reject);
      const status = res.statusCode ?? 500;
      if (status < 200 || status >= 300) {
        res.destroy();
        reject(new MilestoneRequestError(-32027, "The webhook callback declined delivery.", { reason: status >= 500 ? "http_5xx" : "http_4xx" }));
        return;
      }
      if (!("challenge" in body)) {
        res.destroy();
        resolve("");
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes <= 4096) chunks.push(chunk);
        else res.destroy(new Error("Webhook verification response exceeds the size limit."));
      });
      res.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    });
    req.once("error", reject);
    req.end(payload);
  });
}

interface Approval {
  details: MilestoneWebhookApproval;
  key: string;
  signal: AbortSignal;
  expiresAt: number;
  approved: boolean;
}

interface Sink {
  id: string;
  secret: Buffer;
  signal: AbortSignal;
  controller: AbortController;
  expiresAt: number;
  stopExpiry: () => void;
  started: boolean;
  cursor: string;
}

export class McpWebhookSinkManager implements MilestoneWebhookSinks {
  private readonly pending = new Map<string, Approval>();
  private readonly sinks = new Map<string, Sink>();
  private readonly deliveryKey = randomBytes(32);
  private readonly verifying = new Map<string, AbortController>();

  constructor(
    private readonly source: MilestoneSource,
    private readonly options: WebhookOptions = {},
  ) {}

  approval(id: string): MilestoneWebhookApproval | undefined {
    this.sweepApprovals();
    const pending = this.pending.get(id);
    return pending && !pending.approved ? pending.details : undefined;
  }

  decide(id: string, approved: boolean): boolean {
    if (!this.approval(id)) return false;
    if (approved) this.pending.get(id)!.approved = true;
    else this.pending.delete(id);
    return true;
  }

  async subscribe(read: MilestoneSubscribe, grant: MilestoneGrant, signal: AbortSignal): Promise<MilestoneSubscribeResult> {
    const url = parseCallback(read.delivery.url, this.options.testLoopbackOrigin);
    const secret = secretBytes(read.delivery.secret);
    const filter = canonicalFilter(read.arguments);
    const key = this.key(read.name, url, filter, grant);
    const active = AbortSignal.any([grant.signal, signal]);
    active.throwIfAborted();
    const now = this.now();
    const expiresAt = Math.min(grant.expiresAt, now + Math.max(MIN_LEASE_MS, Math.min(MAX_LEASE_MS, read.ttlMs ?? MAX_LEASE_MS)));
    if (expiresAt <= now) throw new MilestoneRequestError(-32024, "This grant has expired.");
    const existing = this.sinks.get(key);
    if (existing && existing.expiresAt > now && !existing.signal.aborted) {
      if (!existing.started) throw new MilestoneRequestError(-32025, "This webhook subscription is still starting.", { limit: "subscriptions" });
      existing.secret = secret;
      this.setExpiry(existing, expiresAt);
      return this.result(key, existing, false, false);
    }
    if (existing) this.remove(key, existing);
    this.sweepApprovals();
    if (this.verifying.has(key)) throw new MilestoneRequestError(-32025, "This webhook is already being verified.", { limit: "subscriptions" });
    const approval = [...this.pending.values()].find((candidate) => candidate.key === key);
    if (!approval) {
      if (this.pending.size >= MAX_PENDING) throw new MilestoneRequestError(-32025, "Too many webhook approvals are pending.", { limit: "approvals", max: MAX_PENDING });
      const id = randomBytes(24).toString("base64url");
      this.pending.set(id, {
        details: { id, clientName: grant.clientName, url: url.href, name: read.name, arguments: filter, workspaces: [...grant.workspaces] },
        key, signal: grant.signal, expiresAt: Math.min(grant.expiresAt, now + APPROVAL_MS), approved: false,
      });
      return { kind: "approval", requestId: id };
    }
    if (!approval.approved) return { kind: "approval", requestId: approval.details.id };
    if (this.sinks.size + this.verifying.size >= MAX_SINKS) throw new MilestoneRequestError(-32025, "Too many webhook subscriptions.", { limit: "subscriptions", max: MAX_SINKS });
    this.pending.delete(approval.details.id);
    const controller = new AbortController();
    this.verifying.set(key, controller);
    const sink: Sink = {
      id: `sub_${randomBytes(24).toString("base64url")}`,
      secret, controller, signal: AbortSignal.any([controller.signal, grant.signal]),
      cursor: "", expiresAt, stopExpiry: () => {}, started: false,
    };
    try {
      const operation = AbortSignal.any([active, sink.signal]);
      // The strict Host port accepts only milestone reads. Keep delivery credentials and lease details in Main.
      const query: MilestoneRead = {
        name: read.name, arguments: filter, cursor: read.cursor,
        ...(read.maxAgeMs !== undefined ? { maxAgeMs: read.maxAgeMs } : {}),
      };
      const page = await this.source.poll(query, grant.workspaces, operation);
      await this.verify(url, sink, operation);
      operation.throwIfAborted();
      if (expiresAt <= this.now()) throw new MilestoneRequestError(-32024, "This subscription offer has expired.");
      sink.cursor = page.startCursor;
      this.sinks.set(key, sink);
      this.setExpiry(sink, expiresAt);
      sink.signal.addEventListener("abort", () => this.remove(key, sink), { once: true });
      return this.result(key, sink, page.truncated, true, () => {
        void this.deliver(key, sink, url, { ...query, cursor: page.startCursor }, grant.workspaces);
      });
    } finally {
      this.verifying.delete(key);
    }
  }

  unsubscribe(read: MilestoneUnsubscribe, grant: MilestoneGrant): void {
    grant.signal.throwIfAborted();
    const url = parseCallback(read.delivery.url, this.options.testLoopbackOrigin);
    const key = this.key(read.name, url, canonicalFilter(read.arguments), grant);
    const sink = this.sinks.get(key);
    if (sink) {
      this.remove(key, sink);
      return;
    }
    const verifying = this.verifying.get(key);
    if (verifying) {
      verifying.abort();
      return;
    }
    const approval = [...this.pending.values()].find((candidate) => candidate.key === key);
    if (approval) {
      this.pending.delete(approval.details.id);
      return;
    }
    throw new MilestoneRequestError(-32023, "Webhook subscription not found.", { kind: "subscription" });
  }

  private async verify(url: URL, sink: Sink, signal: AbortSignal): Promise<void> {
    const challenge = randomBytes(24).toString("base64url");
    try {
      const raw = await post(url, { type: "verification", challenge }, `msg_verification_${challenge}`, sink, signal, this.now(), this.options);
      const parsed: unknown = JSON.parse(raw);
      const echoed = typeof parsed === "object" && parsed !== null && "challenge" in parsed ? parsed.challenge : null;
      const expected = Buffer.from(challenge);
      if (typeof echoed === "string") {
        const actual = Buffer.from(echoed);
        if (actual.length === expected.length && timingSafeEqual(actual, expected)) return;
      }
    } catch (error) {
      if (error instanceof MilestoneRequestError) throw error;
      if (signal.aborted) throw signal.reason;
    }
    throw new MilestoneRequestError(-32027, "The webhook callback could not be verified.", { reason: "challenge_failed" });
  }

  private async deliver(key: string, sink: Sink, url: URL, read: MilestoneRead, workspaces: readonly string[]): Promise<void> {
    try {
      for await (const page of this.source.follow(read, workspaces, sink.signal, () => this.remove(key, sink))) {
        if (sink.signal.aborted) break;
        if (page.truncated) {
          await this.send(url, sink, { type: "gap", cursor: page.startCursor }, "gap", page.startCursor);
          sink.cursor = page.startCursor;
        }
        for (const event of page.events) {
          await this.send(url, sink, event, "event", event.eventId);
          sink.cursor = event.cursor;
        }
        sink.cursor = page.cursor;
      }
    } catch {
      if (!sink.signal.aborted) log.warn(undefined, "A webhook subscription stopped after delivery failed.");
    } finally {
      this.remove(key, sink);
    }
  }

  private async send(url: URL, sink: Sink, body: object, kind: string, identity: string): Promise<void> {
    const id = createHmac("sha256", this.deliveryKey).update(JSON.stringify([sink.id, kind, identity])).digest("base64url");
    await post(url, body, `msg_${kind}_${id}`, sink, sink.signal, this.now(), this.options);
  }

  private result(key: string, sink: Sink, truncated: boolean, fresh: boolean, deliver?: () => void): MilestoneSubscribeResult {
    return {
      kind: "active", id: sink.id, refreshBefore: new Date(sink.expiresAt).toISOString(), cursor: sink.cursor, truncated,
      start: () => {
        if (sink.started || sink.signal.aborted) return;
        sink.started = true;
        deliver?.();
      },
      discard: () => {
        if (fresh && !sink.started) this.remove(key, sink);
      },
    };
  }

  private setExpiry(sink: Sink, at: number): void {
    sink.stopExpiry();
    sink.expiresAt = at;
    const timer = setTimeout(() => sink.controller.abort(), Math.max(0, at - this.now()));
    timer.unref();
    sink.stopExpiry = () => clearTimeout(timer);
  }

  private remove(key: string, sink: Sink): void {
    if (this.sinks.get(key) !== sink) return;
    this.sinks.delete(key);
    sink.stopExpiry();
    sink.controller.abort();
  }

  private key(name: string, url: URL, filter: MilestoneFilter, grant: MilestoneGrant): string {
    return JSON.stringify([grant.id, [...grant.workspaces].sort(), name, url.href, filter]);
  }

  private sweepApprovals(): void {
    for (const [id, approval] of this.pending) {
      if (approval.signal.aborted || approval.expiresAt <= this.now()) this.pending.delete(id);
    }
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}
