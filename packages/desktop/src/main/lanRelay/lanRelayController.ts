// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The LAN member relay in Main (specs/lan-member-relay.md). One listener per feature (guardian link,
// lesson session), each with an ephemeral certificate and single-use codes that the owning window
// issues for member references its Local Host chose. Main authenticates a token to its reference
// and relays every request to that window; it never decides what a member may see or do, and keeps
// nothing on disk. Electron-free.
import { randomUUID } from "node:crypto";
import {
  formatLanRelayInvitation,
  LAN_RELAY_CODE_TTL_MS,
  LAN_RELAY_MAX_CODES,
  LAN_RELAY_MAX_MEMBERS,
  LAN_RELAY_REQUEST_TIMEOUT_MS,
  lanRelayIssueCodeRequestSchema,
  lanRelayNotifyRequestSchema,
  lanRelayResultSchema,
  lanRelayRevokeRequestSchema,
  lanRelayStartRequestSchema,
  type LanRelayFeature,
  type LanRelayRequest,
  type LanRelayResult,
  type LanRelayState,
  type RemoteControlInterfaceOption,
} from "@orvlet/shared";
import {
  createPairingCode,
  formatPairingCode,
  issueDeviceToken,
  normalizePairingCode,
  RemoteControlRateLimiter,
  verifyDeviceToken,
} from "../remoteControl/remoteControlAuth.js";
import {
  certificateFingerprint,
  createRemoteControlCertificate,
  type RemoteControlCertificate,
} from "../remoteControl/remoteControlCertificate.js";
import { formatRemoteControlUrl, resolveRemoteControlListenAddress } from "../remoteControl/remoteControlNetwork.js";
import { VersionedValue } from "../remoteControl/remoteControlVersioned.js";
import { LAN_RELAY_LONG_POLL_MS, startLanRelayListener, type LanRelayListener, type LanRelayMemberIdentity } from "./lanRelayHttp.js";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

export interface LanRelayControllerDeps {
  listInterfaces(): RemoteControlInterfaceOption[];
  now(): number;
  logger: Logger;
  onStateChanged(): void;
  /** Hands a member request to the owning window; false when that window is gone. */
  sendRequest(windowId: number, request: LanRelayRequest): boolean;
  createCertificate?(address: string): Promise<RemoteControlCertificate>;
  /** Static member page of a feature. */
  assets(feature: LanRelayFeature): Record<string, { contentType: string; body: string }>;
}

interface Member {
  id: string;
  ref: string;
  name: string;
  tokenHash: string;
  joinedAt: number;
  abort: AbortController;
}

interface Code {
  ref: string;
  label: string;
  code: string;
  expiresAt: number;
}

interface Session {
  feature: LanRelayFeature;
  windowId: number;
  url: string;
  fingerprint: string;
  startedAt: number;
  listener: LanRelayListener | null;
  limiter: RemoteControlRateLimiter;
  codes: Code[];
  members: Member[];
  versions: Map<string, VersionedValue<number>>;
  pending: Map<string, { ref: string; timer: ReturnType<typeof setTimeout>; resolve: (result: { status: number; body: unknown }) => void }>;
}

export class LanRelayController {
  private readonly sessions = new Map<LanRelayFeature, Session>();
  private error: string | null = null;
  private operation: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: LanRelayControllerDeps) {}

  private serialize<T>(run: () => Promise<T>): Promise<T> {
    const next = this.operation.then(run, run);
    this.operation = next.catch(() => undefined);
    return next;
  }

  getState(windowId: number | null): LanRelayState {
    const now = this.deps.now();
    return {
      interfaces: this.deps.listInterfaces(),
      error: this.error,
      sessions: [...this.sessions.values()].map((session) => {
        const ownedHere = windowId !== null && windowId === session.windowId;
        return {
          feature: session.feature,
          url: session.url,
          fingerprint: session.fingerprint,
          startedAt: session.startedAt,
          ownedHere,
          // Codes are shown only in the window that owns the session.
          codes: ownedHere
            ? session.codes
                .filter((code) => code.expiresAt > now)
                .map((code) => ({ ref: code.ref, label: code.label, code: formatPairingCode(code.code), expiresAt: code.expiresAt }))
            : [],
          members: session.members.map((member) => ({ ref: member.ref, name: member.name, joinedAt: member.joinedAt })),
        };
      }),
    };
  }

  /** The invitation text for a code, for the owning window to show or copy. */
  invitationFor(feature: LanRelayFeature, ref: string): string | null {
    const session = this.sessions.get(feature);
    const code = session?.codes.find((candidate) => candidate.ref === ref && candidate.expiresAt > this.deps.now());
    return session && code ? formatLanRelayInvitation(session.url, session.fingerprint, formatPairingCode(code.code)) : null;
  }

  private emit(): void {
    this.deps.onStateChanged();
  }

  start(windowId: number, input: unknown): Promise<LanRelayState> {
    return this.serialize(async () => {
      const parsed = lanRelayStartRequestSchema.safeParse(input);
      if (!parsed.success) throw new Error("The listener settings are not valid.");
      const request = parsed.data;
      const existing = this.sessions.get(request.feature);
      if (existing) {
        this.error = existing.windowId === windowId ? null : "Another window is already using this. Close it there first.";
        this.emit();
        return this.getState(windowId);
      }
      const resolved = resolveRemoteControlListenAddress(request.address, this.deps.listInterfaces());
      if (!resolved.ok) {
        this.error = resolved.error;
        this.emit();
        return this.getState(windowId);
      }
      this.error = null;
      const certificate = await (this.deps.createCertificate ?? createRemoteControlCertificate)(resolved.address);
      const session: Session = {
        feature: request.feature,
        windowId,
        url: "",
        fingerprint: certificateFingerprint(certificate.certificatePem),
        startedAt: this.deps.now(),
        listener: null,
        limiter: new RemoteControlRateLimiter(),
        codes: [],
        members: [],
        versions: new Map(),
        pending: new Map(),
      };
      try {
        session.listener = await startLanRelayListener({
          feature: request.feature,
          address: resolved.address,
          port: request.port,
          certificatePem: certificate.certificatePem,
          privateKeyPem: certificate.privateKeyPem,
          backend: this.backendFor(session),
          limiter: session.limiter,
          assets: this.deps.assets(request.feature),
          onError: (error) => this.deps.logger.warn(`[lan-relay:${request.feature}] request failed`, error),
        });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        this.error = code === "EADDRINUSE" ? `Port ${request.port} is already in use. Choose another port.` : "The listener could not start.";
        this.deps.logger.warn(`[lan-relay:${request.feature}] ${this.error}`);
        this.emit();
        return this.getState(windowId);
      }
      session.url = formatRemoteControlUrl(resolved.address, session.listener.port);
      this.sessions.set(request.feature, session);
      this.deps.logger.info(`[lan-relay:${request.feature}] listening on a ${resolved.kind} address, port ${session.listener.port}`);
      this.emit();
      return this.getState(windowId);
    });
  }

  private owned(windowId: number, feature: LanRelayFeature): Session | null {
    const session = this.sessions.get(feature);
    return session && session.windowId === windowId ? session : null;
  }

  issueCode(windowId: number, input: unknown): Promise<{ state: LanRelayState; invitation: string | null }> {
    return this.serialize(async () => {
      const parsed = lanRelayIssueCodeRequestSchema.safeParse(input);
      if (!parsed.success) throw new Error("Expected a member reference and a label.");
      const session = this.owned(windowId, parsed.data.feature);
      if (!session) throw new Error("Start listening first.");
      const now = this.deps.now();
      session.codes = session.codes.filter((code) => code.expiresAt > now && code.ref !== parsed.data.ref);
      if (session.codes.length >= LAN_RELAY_MAX_CODES) throw new Error("Too many open codes. Let some expire or revoke them.");
      session.codes.push({ ref: parsed.data.ref, label: parsed.data.label, code: createPairingCode(), expiresAt: now + LAN_RELAY_CODE_TTL_MS });
      this.emit();
      return { state: this.getState(windowId), invitation: this.invitationFor(parsed.data.feature, parsed.data.ref) };
    });
  }

  /** Ends access for these references at once: open codes, tokens and waiting requests. */
  revoke(windowId: number, input: unknown): Promise<LanRelayState> {
    return this.serialize(async () => {
      const parsed = lanRelayRevokeRequestSchema.safeParse(input);
      if (!parsed.success) throw new Error("Expected member references.");
      const session = this.owned(windowId, parsed.data.feature);
      if (session) this.revokeRefs(session, parsed.data.refs);
      return this.getState(windowId);
    });
  }

  private revokeRefs(session: Session, refs: readonly string[]): void {
    const gone = new Set(refs);
    session.codes = session.codes.filter((code) => !gone.has(code.ref));
    for (const member of session.members.filter((candidate) => gone.has(candidate.ref))) member.abort.abort();
    session.members = session.members.filter((candidate) => !gone.has(candidate.ref));
    for (const [requestId, pending] of session.pending) {
      if (!gone.has(pending.ref)) continue;
      clearTimeout(pending.timer);
      session.pending.delete(requestId);
      pending.resolve({ status: 401, body: { error: "Your access ended." } });
    }
    for (const ref of gone) session.versions.get(ref)?.release();
    this.emit();
  }

  notify(windowId: number, input: unknown): void {
    const parsed = lanRelayNotifyRequestSchema.safeParse(input);
    if (!parsed.success) return;
    const session = this.owned(windowId, parsed.data.feature);
    if (session) this.bump(session, parsed.data.refs);
  }

  private bump(session: Session, refs: readonly string[]): void {
    for (const ref of refs) {
      const version = this.versionOf(session, ref);
      version.set(version.get().value + 1);
    }
  }

  private versionOf(session: Session, ref: string): VersionedValue<number> {
    let version = session.versions.get(ref);
    if (!version) {
      version = new VersionedValue(0);
      session.versions.set(ref, version);
    }
    return version;
  }

  /** The window's answer to a relayed request. A result for an unknown request id is ignored. */
  resolve(windowId: number, input: unknown): void {
    const parsed = lanRelayResultSchema.safeParse(input);
    if (!parsed.success) return;
    const result: LanRelayResult = parsed.data;
    for (const session of this.sessions.values()) {
      if (session.windowId !== windowId) continue;
      const pending = session.pending.get(result.requestId);
      if (!pending) continue;
      clearTimeout(pending.timer);
      session.pending.delete(result.requestId);
      if (result.revoke?.length) this.revokeRefs(session, result.revoke);
      if (result.notify?.length) this.bump(session, result.notify);
      pending.resolve({ status: result.status, body: result.body });
      return;
    }
  }

  stop(windowId: number, feature: LanRelayFeature): Promise<LanRelayState> {
    return this.serialize(async () => {
      const session = this.owned(windowId, feature);
      if (session) await this.close(session);
      return this.getState(windowId);
    });
  }

  private async close(session: Session): Promise<void> {
    this.sessions.delete(session.feature);
    for (const member of session.members) member.abort.abort();
    for (const [requestId, pending] of session.pending) {
      clearTimeout(pending.timer);
      session.pending.delete(requestId);
      pending.resolve({ status: 503, body: { error: "The other Mac stopped listening." } });
    }
    for (const version of session.versions.values()) version.release();
    await session.listener?.close();
    this.deps.logger.info(`[lan-relay:${session.feature}] stopped`);
    this.emit();
  }

  forgetWindow(windowId: number): Promise<void> {
    return this.serialize(async () => {
      for (const session of [...this.sessions.values()]) if (session.windowId === windowId) await this.close(session);
    });
  }

  async shutdown(): Promise<void> {
    await this.serialize(async () => {
      for (const session of [...this.sessions.values()]) await this.close(session);
    });
  }

  private backendFor(session: Session) {
    return {
      now: () => this.deps.now(),
      join: ({ code }: { code: string; source: string }) => {
        const now = this.deps.now();
        const normalized = normalizePairingCode(code);
        const match = session.codes.find((candidate) => candidate.code === normalized);
        if (!match) return { ok: false as const, reason: "wrong" as const };
        // Single use: the code is gone whether or not it was still valid.
        session.codes = session.codes.filter((candidate) => candidate !== match);
        this.emit();
        if (match.expiresAt <= now) return { ok: false as const, reason: "expired" as const };
        if (session.members.length >= LAN_RELAY_MAX_MEMBERS) return { ok: false as const, reason: "full" as const };
        // One device per reference: a new join replaces the earlier token of the same person.
        for (const earlier of session.members.filter((candidate) => candidate.ref === match.ref)) earlier.abort.abort();
        session.members = session.members.filter((candidate) => candidate.ref !== match.ref);
        const issued = issueDeviceToken();
        const member: Member = { id: issued.deviceId, ref: match.ref, name: match.label, tokenHash: issued.tokenHash, joinedAt: now, abort: new AbortController() };
        session.members.push(member);
        this.deps.logger.info(`[lan-relay:${session.feature}] a member joined`);
        this.emit();
        return { ok: true as const, token: issued.token, member: { ref: member.ref, name: member.name, tokenId: member.id } };
      },
      authenticate: (authorization: string | undefined): LanRelayMemberIdentity | null => {
        const member = verifyDeviceToken(authorization, session.members);
        return member ? { ref: member.ref, name: member.name, tokenId: member.id } : null;
      },
      memberSignal: (identity: LanRelayMemberIdentity) =>
        session.members.find((member) => member.id === identity.tokenId)?.abort.signal ?? AbortSignal.abort(),
      events: async (identity: LanRelayMemberIdentity, after: number | null, signal: AbortSignal) => {
        const version = this.versionOf(session, identity.ref);
        await version.wait(after, LAN_RELAY_LONG_POLL_MS, signal);
        return { version: version.get().version };
      },
      relay: (identity: LanRelayMemberIdentity, request: { route: string; method: "GET" | "POST"; query: Record<string, string>; body?: unknown }) =>
        new Promise<{ status: number; body: unknown }>((resolve) => {
          const requestId = randomUUID();
          const timer = setTimeout(() => {
            session.pending.delete(requestId);
            resolve({ status: 504, body: { error: "The other Mac did not answer in time." } });
          }, LAN_RELAY_REQUEST_TIMEOUT_MS);
          session.pending.set(requestId, { ref: identity.ref, timer, resolve });
          const sent = this.deps.sendRequest(session.windowId, {
            requestId,
            feature: session.feature,
            memberRef: identity.ref,
            memberName: identity.name,
            route: request.route,
            method: request.method,
            query: request.query,
            ...(request.body !== undefined ? { body: request.body } : {}),
          });
          if (!sent) {
            clearTimeout(timer);
            session.pending.delete(requestId);
            resolve({ status: 503, body: { error: "The other Mac's window is closed." } });
          }
        }),
      leave: (identity: LanRelayMemberIdentity) => {
        const member = session.members.find((candidate) => candidate.id === identity.tokenId);
        if (!member) return;
        member.abort.abort();
        session.members = session.members.filter((candidate) => candidate !== member);
        this.emit();
      },
    };
  }
}
