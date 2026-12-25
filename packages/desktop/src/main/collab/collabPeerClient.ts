// Joining another Mac's shared conversation (specs/collab-group-conversation-row1477.md,
// "Invitation with a pinned fingerprint"). The invitation names the host's address, the SHA-256
// fingerprint of its ephemeral certificate and the single-use code. Every connection is pinned: the
// TLS handshake completes, the peer certificate's fingerprint is compared with the invitation's, and
// only then is the HTTP request written, so a code never reaches a server that is not the host.
// The token lives only in this object. Electron-free so two clients can be tested on loopback.
import { request as httpsRequest } from "node:https";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import {
  collabFeedEntrySchema,
  collabTaskViewSchema,
  isPrivateNetworkHost,
  type CollabAttachment,
  type CollabPeerPostResult,
  type CollabPeerState,
  type CollabPeerView,
  type CollabPromptOutcome,
} from "@orvlet/shared";

export const COLLAB_PEER_POLL_TIMEOUT_MS = 35_000;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export const COLLAB_PIN_MISMATCH =
  "The host's certificate does not match the invitation. Do not join; ask the host for a new invitation.";

export interface CollabInvitation {
  hostname: string;
  port: number;
  /** Upper-case hex pairs separated by colons, as `X509Certificate.fingerprint256`. */
  fingerprint: string;
  code: string;
}

function normalizeFingerprint(value: string): string | null {
  const hex = value.replace(/[:\s]/gu, "").toUpperCase();
  return /^[0-9A-F]{64}$/u.test(hex) ? hex.match(/../gu)!.join(":") : null;
}

/** Parses `https://<address>:<port>/#fp=<fingerprint>&code=<code>`. Pure. */
export function parseCollabInvitation(text: string): { ok: true; invitation: CollabInvitation } | { ok: false; error: string } {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return { ok: false, error: "That is not an invitation. Paste the whole invitation the host copied." };
  }
  if (url.protocol !== "https:") return { ok: false, error: "An invitation starts with https://." };
  const hostname = url.hostname.replace(/^\[|\]$/gu, "");
  if (!isPrivateNetworkHost(hostname)) {
    return { ok: false, error: "The invitation's address is not on this Mac or your local network." };
  }
  const fragment = new URLSearchParams(url.hash.replace(/^#/u, ""));
  const fingerprint = normalizeFingerprint(fragment.get("fp") ?? "");
  const code = (fragment.get("code") ?? "").trim();
  if (!fingerprint) return { ok: false, error: "The invitation has no certificate fingerprint. Ask the host to copy the invitation again." };
  if (!/^[A-Za-z0-9-]{4,32}$/u.test(code)) return { ok: false, error: "The invitation has no code. Ask the host for a new invitation." };
  const port = url.port ? Number(url.port) : 443;
  return { ok: true, invitation: { hostname, port, fingerprint, code } };
}

export class PeerHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** One pinned TLS connection: resolves only after the peer certificate matched the fingerprint. */
function pinnedSocket(invitation: CollabInvitation, signal: AbortSignal | undefined): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    // The certificate is self-signed; it is trusted by its pinned fingerprint, checked below before
    // anything is written.
    const socket = tlsConnect({
      host: invitation.hostname,
      port: invitation.port,
      rejectUnauthorized: false,
      ...(/^[\d.:]+$/u.test(invitation.hostname) ? {} : { servername: invitation.hostname }),
      minVersion: "TLSv1.2",
    });
    const fail = (error: Error) => {
      socket.destroy();
      reject(error);
    };
    const onAbort = () => fail(new Error("Cancelled."));
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("error", (error) => {
      signal?.removeEventListener("abort", onAbort);
      reject(new PeerHttpError(0, `The host could not be reached (${(error as NodeJS.ErrnoException).code ?? error.message}).`));
    });
    socket.once("secureConnect", () => {
      signal?.removeEventListener("abort", onAbort);
      const presented = socket.getPeerX509Certificate()?.fingerprint256 ?? "";
      if (normalizeFingerprint(presented) !== invitation.fingerprint) {
        fail(new PeerHttpError(0, COLLAB_PIN_MISMATCH));
        return;
      }
      resolve(socket);
    });
  });
}

/** One JSON request over a pinned connection (also used for a shared project's member API). */
export async function pinnedRequest(
  invitation: CollabInvitation,
  options: { method: "GET" | "POST"; path: string; token?: string | null; body?: unknown; signal?: AbortSignal; timeoutMs?: number },
): Promise<Record<string, unknown>> {
  const socket = await pinnedSocket(invitation, options.signal);
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
  const host = invitation.hostname.includes(":") ? `[${invitation.hostname}]:${invitation.port}` : `${invitation.hostname}:${invitation.port}`;
  return new Promise((resolve, reject) => {
    const request = httpsRequest(
      {
        method: options.method,
        path: `/api/v1/${options.path}`,
        createConnection: () => socket,
        headers: {
          host,
          accept: "application/json",
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
          ...(payload ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) } : {}),
        },
        signal: options.signal,
        timeout: options.timeoutMs ?? REQUEST_TIMEOUT_MS,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            request.destroy(new PeerHttpError(0, "The host's answer was too large."));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          socket.destroy();
          let body: Record<string, unknown> = {};
          try {
            body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          } catch {
            body = {};
          }
          const status = response.statusCode ?? 0;
          if (status >= 200 && status < 300) resolve(body);
          else reject(new PeerHttpError(status, typeof body.error === "string" ? body.error : `The host answered ${status}.`));
        });
      },
    );
    request.on("timeout", () => request.destroy(new PeerHttpError(0, "The host did not answer in time.")));
    request.on("error", (error) => {
      socket.destroy();
      reject(error instanceof PeerHttpError ? error : new PeerHttpError(0, error.message));
    });
    if (payload) request.write(payload);
    request.end();
  });
}

const OUTCOMES: ReadonlySet<string> = new Set(["done", "refused", "stale", "failed"]);

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

/** This Orvlet's single join of another host's shared conversation. */
export class CollabPeerClient {
  private state: CollabPeerState = { status: "idle", host: null, guest: null, view: null, error: null };
  private invitation: CollabInvitation | null = null;
  private token: string | null = null;
  private loop: AbortController | null = null;
  private generation = 0;

  constructor(
    private readonly deps: { logger: Logger; onStateChanged(state: CollabPeerState): void },
  ) {}

  getState(): CollabPeerState {
    return this.state;
  }

  private set(next: Partial<CollabPeerState>): void {
    this.state = { ...this.state, ...next };
    this.deps.onStateChanged(this.state);
  }

  /** Joins with a pinned invitation; any earlier join ends first. */
  async join(invitationText: string, name: string | undefined): Promise<CollabPeerState> {
    await this.leave(null);
    const parsed = parseCollabInvitation(invitationText);
    if (!parsed.ok) {
      this.set({ status: "ended", error: parsed.error, host: null, guest: null, view: null });
      return this.state;
    }
    const generation = ++this.generation;
    const invitation = parsed.invitation;
    this.invitation = invitation;
    this.set({ status: "joining", host: `${invitation.hostname}:${invitation.port}`, guest: null, view: null, error: null });
    try {
      const result = await pinnedRequest(invitation, {
        method: "POST",
        path: "join",
        body: { code: invitation.code, ...(name?.trim() ? { name: name.trim() } : {}) },
      });
      if (generation !== this.generation) return this.state;
      const guest = result.guest as { id?: unknown; name?: unknown } | undefined;
      if (typeof result.token !== "string" || typeof guest?.id !== "string" || typeof guest.name !== "string") {
        throw new PeerHttpError(0, "The host's answer was not understood.");
      }
      this.token = result.token;
      this.deps.logger.info("[collab-peer] joined a shared conversation");
      this.set({ status: "joined", guest: { id: guest.id, name: guest.name } });
      this.startLoop(generation);
    } catch (error) {
      if (generation !== this.generation) return this.state;
      this.deps.logger.warn("[collab-peer] join failed");
      this.invitation = null;
      this.set({ status: "ended", error: error instanceof Error ? error.message : "Joining failed." });
    }
    return this.state;
  }

  private startLoop(generation: number): void {
    const loop = new AbortController();
    this.loop = loop;
    void (async () => {
      let version: number | null = null;
      let failures = 0;
      while (!loop.signal.aborted && generation === this.generation && this.invitation && this.token) {
        try {
          const data = await pinnedRequest(this.invitation, {
            method: "GET",
            path: `view${version === null ? "" : `?after=${version}`}`,
            token: this.token,
            signal: loop.signal,
            timeoutMs: COLLAB_PEER_POLL_TIMEOUT_MS,
          });
          if (loop.signal.aborted || generation !== this.generation) return;
          failures = 0;
          version = typeof data.version === "number" ? data.version : version;
          if (typeof data.ended === "string" && data.ended) {
            this.end(data.ended);
            return;
          }
          this.set({ view: toView(data) });
        } catch (error) {
          if (loop.signal.aborted || generation !== this.generation) return;
          if (error instanceof PeerHttpError && (error.status === 401 || error.status === 410)) {
            this.end(error.message);
            return;
          }
          failures += 1;
          if (failures >= 3) {
            this.end("The connection to the host was lost. The host may have stopped sharing.");
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 2_000));
        }
      }
    })();
  }

  private end(reason: string): void {
    this.loop?.abort();
    this.loop = null;
    this.token = null;
    this.invitation = null;
    this.generation += 1;
    this.set({ status: "ended", error: reason });
  }

  /** A message to the people thread; `@AI` asks the AI when the host made this guest a contributor. */
  async post(text: string, attachment?: CollabAttachment): Promise<CollabPeerPostResult> {
    if (!this.invitation || !this.token) return { ok: false, error: "You are not in a shared conversation." };
    try {
      const result = await pinnedRequest(this.invitation, {
        method: "POST",
        path: "comment",
        token: this.token,
        body: { text, ...(attachment ? { attachment } : {}) },
        timeoutMs: 45_000,
      });
      const ai = result.ai as { outcome?: unknown; message?: unknown } | undefined;
      return {
        ok: true,
        ...(ai && typeof ai.outcome === "string" && OUTCOMES.has(ai.outcome)
          ? { ai: { outcome: ai.outcome as CollabPromptOutcome, ...(typeof ai.message === "string" ? { message: ai.message } : {}) } }
          : {}),
      };
    } catch (error) {
      if (error instanceof PeerHttpError && error.status === 401) this.end(error.message);
      return { ok: false, error: error instanceof Error ? error.message : "The message was not sent." };
    }
  }

  /** An attachment's content by id, or null. */
  async attachment(id: string): Promise<CollabAttachment | null> {
    if (!this.invitation || !this.token) return null;
    try {
      const result = await pinnedRequest(this.invitation, { method: "GET", path: `attachment?id=${encodeURIComponent(id)}`, token: this.token });
      return typeof result.text === "string" && typeof result.name === "string" ? (result as unknown as CollabAttachment) : null;
    } catch {
      return null;
    }
  }

  /** Leaves (telling the host when still joined). `reason` null resets to idle. */
  async leave(reason: string | null = "You left the shared conversation."): Promise<void> {
    const invitation = this.invitation;
    const token = this.token;
    this.loop?.abort();
    this.loop = null;
    this.token = null;
    this.invitation = null;
    this.generation += 1;
    if (invitation && token) {
      await pinnedRequest(invitation, { method: "POST", path: "leave", token, body: {}, timeoutMs: 5_000 }).catch(() => undefined);
    }
    this.set(
      reason === null
        ? { status: "idle", host: null, guest: null, view: null, error: null }
        : { status: "ended", error: reason },
    );
  }
}

/** The host's view, validated: it comes from another computer. */
function toView(data: Record<string, unknown>): CollabPeerView {
  const task = collabTaskViewSchema.safeParse(data.task);
  const feed = Array.isArray(data.feed) ? data.feed.slice(-200) : [];
  return {
    task: task.success ? task.data : null,
    feed: feed.flatMap((entry) => {
      const parsed = collabFeedEntrySchema.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    }),
    canPrompt: data.canPrompt === true,
    role: data.role === "viewer" || data.role === "contributor" ? data.role : "commenter",
    participants: Array.isArray(data.participants)
      ? data.participants.slice(0, 8).flatMap((value) => {
          const item = value as { id?: unknown; name?: unknown; role?: unknown };
          return typeof item.id === "string" && typeof item.name === "string" && (item.role === "viewer" || item.role === "commenter" || item.role === "contributor")
            ? [{ id: item.id.slice(0, 128), name: item.name.slice(0, 48), role: item.role }]
            : [];
        })
      : [],
    you: typeof data.you === "string" ? data.you : "",
  };
}
