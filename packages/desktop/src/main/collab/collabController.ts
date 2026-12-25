/* oxlint-disable eslint(max-lines) -- One sharing session: listener, pairing, guest, feed, prompts and the co-editing relay commands. */
// Live session sharing in Main (specs/collab.md, specs/collab-coediting-multi-guest-row1247.md): one
// sharing session at a time, its listener, the ephemeral certificate, the single-use pairing code, up
// to four authenticated guests with their own prompt grants, the feed and the latest projection the
// sharing window reported. It relays guest prompts to that window and never reads
// or changes task state itself. Its only files are the short-lived upload staging of the guest
// question inbox; nothing about the session is persisted. Electron-free.
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COLLAB_DEFAULT_GUEST_ROLE,
  COLLAB_HOST_NAME,
  COLLAB_INBOX_HOLD_TIMEOUT_MS,
  COLLAB_INBOX_MAX_BASE64_CHARS,
  COLLAB_INBOX_MAX_REQUEST_BYTES,
  COLLAB_MAX_ATTACHMENTS,
  COLLAB_MENTION_AI,
  COLLAB_MENTION_HOST,
  COLLAB_MAX_DURATION_MS,
  COLLAB_MAX_FEED,
  COLLAB_MAX_GUESTS,
  COLLAB_MAX_NAME_CHARS,
  collabInboxGuestBodySchema,
  collabInboxImageMediaType,
  collabStartRequestSchema,
  deriveRemoteDeviceName,
  normalizeRemoteDeviceName,
  normalizeCollabInboxMediaType,
  parseCollabMentions,
  type CollabAttachment,
  type CollabAttachmentMeta,
  type CollabDocMessages,
  type CollabGuestRole,
  type CollabFeedEntry,
  type CollabGuestPrompt,
  type CollabGuestPromptResult,
  type CollabInboxCancel,
  type CollabInboxHoldCode,
  type CollabInboxHoldResult,
  type CollabInboxUpload,
  type CollabState,
  type CollabTaskReport,
  type CollabTaskView,
  type RemoteControlInterfaceOption,
} from "@orvlet/shared";
import { CollabInboxStaging } from "./collabInboxStaging.js";
import {
  formatPairingCode,
  issueDeviceToken,
  RemoteControlPairing,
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
import { collabListenError as listenError, startCollabListener } from "./collabHttp.js";
import { CollabDocRelay } from "./collabDocRelay.js";
import type {
  CollabGuestIdentity,
  CollabHttpBackend,
  CollabListener,
  CollabPromptAnswer as PromptAnswer,
  CollabSharedView,
} from "./collabHttp.js";

export const COLLAB_PROMPT_TIMEOUT_MS = 20_000;
const VIEWER_REFUSAL = "The host made you a viewer: you can read this conversation but not post.";
const CONTRIBUTORS_ONLY = "Only contributors can ask the AI. The host decides who is a contributor.";
export const COLLAB_MAX_POSTS_PER_MINUTE = 30;

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

export interface CollabControllerDeps {
  listInterfaces(): RemoteControlInterfaceOption[];
  now(): number;
  logger: Logger;
  /** The state changed; the glue sends each window its own view (`getState(windowId)`). */
  onStateChanged(): void;
  /** Hands a guest prompt to the sharing window; false when that window is gone. */
  sendGuestPrompt(windowId: number, prompt: CollabGuestPrompt): boolean;
  createCertificate?(address: string): Promise<RemoteControlCertificate>;
  /** Hands the guest's co-editing messages to the sharing window; false when that window is gone. */
  sendDocToHost?(windowId: number, payload: CollabDocMessages): boolean;
  /** The bundled guest co-editing script (specs/collab-coediting.md), or null when this build has none. */
  loadCoeditScript?(): Promise<string | null>;
  /** Hands one inbox upload to the sharing window; false when that window cannot take it. */
  sendInboxUpload?(windowId: number, upload: CollabInboxUpload): boolean;
  /** The guest disconnected; remove the request if the window already held it. */
  cancelInboxUpload?(windowId: number, cancel: CollabInboxCancel): boolean;
  /** Test seam; production uses the OS temporary directory. */
  inboxStaging?: CollabInboxStaging;
  /** Test seam for exercising the production timeout branch without a 20-second wait. */
  inboxHoldTimeoutMs?: number;
}

interface PendingInboxHold {
  guestId: string;
  requestId: string;
  fileIds: string[];
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
  resolve: (result: InboxHoldAnswer) => void;
}

interface Guest {
  id: string;
  name: string;
  tokenHash: string;
  joinedAt: number;
  /** Aborts this guest's open requests when it leaves or is removed. */
  abort: AbortController;
  /** specs/collab-group-conversation-row1477.md, "Roles"; "contributor" may send prompts. */
  role: CollabGuestRole;
  postTimes: number[];
}

/** Names a guest may not take, so nobody poses as the host or the AI in the people thread. */
const RESERVED_NAMES = [COLLAB_HOST_NAME, "AI", "Orvlet"];

/** A guest name no other connected guest has, so labels and feed entries stay distinct. */
function distinctName(name: string, taken: readonly Guest[]): string {
  const used = new Set([...RESERVED_NAMES, ...taken.map((guest) => guest.name)].map((value) => value.toLowerCase()));
  if (!used.has(name.toLowerCase())) return name;
  for (let index = 2; index <= COLLAB_MAX_GUESTS + 1; index += 1) {
    const suffix = ` (${index})`;
    const candidate = `${name.slice(0, COLLAB_MAX_NAME_CHARS - suffix.length)}${suffix}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
  return name;
}

interface Session {
  id: string;
  taskId: string;
  title: string;
  windowId: number;
  address: string;
  url: string;
  fingerprint: string;
  startedAt: number;
  endsAt: number;
  listener: CollabListener | null;
  pairing: RemoteControlPairing;
  limiter: RemoteControlRateLimiter;
  /** Connected guests in join order, at most `COLLAB_MAX_GUESTS`. */
  guests: Guest[];
  feed: CollabFeedEntry[];
  nextFeedId: number;
  /** Attachment contents by id, oldest first, at most `COLLAB_MAX_ATTACHMENTS`. */
  attachments: Map<string, CollabAttachment>;
  task: CollabTaskView | null;
  /** Shared by every guest; each guest's `canPrompt` is added when its request is answered. */
  view: VersionedValue<CollabSharedView>;
  /** Co-editing relay (specs/collab-coediting.md). */
  doc: CollabDocRelay;
  pendingPrompts: Map<
    string,
    { guestId: string; timer: ReturnType<typeof setTimeout>; resolve: (result: PromptAnswer) => void }
  >;
  /** Uploads waiting for the sharing window's Local Host inbox answer (row 3155). */
  pendingInbox: Map<string, PendingInboxHold>;
}

type InboxHoldAnswer = {
  outcome: "held" | "refused" | "failed" | "stale";
  code?: CollabInboxHoldCode;
  message?: string;
};

function inboxStatusFor(answer: InboxHoldAnswer): 200 | 400 | 410 | 413 | 503 {
  if (answer.outcome === "held") return 200;
  if (answer.outcome === "stale" || answer.code === "stale") return 410;
  if (answer.code === "too_large" || answer.code === "held_limit") return 413;
  if (answer.outcome === "refused" || answer.code === "invalid" || answer.code === "image_type" || answer.code === "too_many_files") return 400;
  return 503;
}

function decodeInboxBase64(value: string): Buffer | null {
  if (value.length > COLLAB_INBOX_MAX_BASE64_CHARS) return null;
  if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(value) || value.length % 4 !== 0) return null;
  const bytes = Buffer.from(value, "base64");
  return bytes.toString("base64") === value ? bytes : null;
}

export class CollabController {
  private session: Session | null = null;
  private starting = false;
  private error: string | null = null;
  private endedReason: string | null = null;
  private operation: Promise<unknown> = Promise.resolve();

  private readonly inboxStaging: CollabInboxStaging;

  constructor(private readonly deps: CollabControllerDeps) {
    this.inboxStaging =
      deps.inboxStaging ?? new CollabInboxStaging(join(tmpdir(), "orvlet-collab-inbox", "v1"));
  }

  private serialize<T>(run: () => Promise<T>): Promise<T> {
    const next = this.operation.then(run, run);
    this.operation = next.catch(() => undefined);
    return next;
  }

  getState(windowId: number | null): CollabState {
    const session = this.session;
    const now = this.deps.now();
    const pairing = session && session.guests.length < COLLAB_MAX_GUESTS ? session.pairing.current(now) : null;
    const first = session?.guests[0];
    return {
      interfaces: this.deps.listInterfaces(),
      starting: this.starting,
      error: this.error,
      endedReason: this.endedReason,
      session: session
        ? {
            sessionId: session.id,
            taskId: session.taskId,
            title: session.title,
            url: session.url,
            fingerprint: session.fingerprint,
            startedAt: session.startedAt,
            endsAt: session.endsAt,
            pairing: pairing ? { code: formatPairingCode(pairing.code), expiresAt: pairing.expiresAt } : null,
            guests: session.guests.map((guest) => ({
              id: guest.id,
              name: guest.name,
              joinedAt: guest.joinedAt,
              allowPrompts: guest.role === "contributor",
              role: guest.role,
            })),
            guest: first ? { name: first.name, joinedAt: first.joinedAt } : null,
            feed: session.feed.map((entry) => ({ ...entry })),
            ownedHere: windowId !== null && windowId === session.windowId,
            doc: session.doc.current(),
            docEnded: session.doc.endedReason(),
            invitation: pairing
              ? `${session.url}#fp=${session.fingerprint}&code=${formatPairingCode(pairing.code)}`
              : null,
          }
        : null,
    };
  }

  private emit(): void {
    this.deps.onStateChanged();
  }

  private refreshView(session: Session): void {
    // A new version wakes every guest's long poll; each answer carries that guest's own grant.
    session.view.set({
      task: session.task,
      feed: session.feed,
      ended: null,
      doc: session.doc.current(),
      // A role change is a new version, so the guest's page learns it at once.
      participants: session.guests.map((guest) => ({ id: guest.id, name: guest.name, role: guest.role })),
    });
  }

  start(windowId: number, input: unknown): Promise<CollabState> {
    return this.serialize(async () => {
      const parsed = collabStartRequestSchema.safeParse(input);
      if (!parsed.success) throw new Error("The sharing settings are not valid.");
      const request = parsed.data;
      if (this.session) {
        this.error =
          this.session.taskId === request.taskId
            ? "This task is already shared."
            : "Another task is being shared. Stop sharing it first.";
        this.emit();
        return this.getState(windowId);
      }
      const resolved = resolveRemoteControlListenAddress(request.address, this.deps.listInterfaces());
      if (!resolved.ok) {
        this.error = resolved.error;
        this.emit();
        return this.getState(windowId);
      }
      this.starting = true;
      this.error = null;
      this.endedReason = null;
      this.emit();
      try {
        const certificate = await (this.deps.createCertificate ?? createRemoteControlCertificate)(resolved.address);
        const now = this.deps.now();
        const session: Session = {
          id: randomUUID(),
          taskId: request.taskId,
          title: request.title,
          windowId,
          address: resolved.address,
          url: "",
          fingerprint: certificateFingerprint(certificate.certificatePem),
          startedAt: now,
          endsAt: now + COLLAB_MAX_DURATION_MS,
          listener: null,
          pairing: new RemoteControlPairing(),
          limiter: new RemoteControlRateLimiter(),
          guests: [],
          feed: [],
          nextFeedId: 1,
          attachments: new Map(),
          task: null,
          view: new VersionedValue<CollabSharedView>({ task: null, feed: [], ended: null, doc: null, participants: [] }),
          doc: new CollabDocRelay(() => this.deps.now(), this.deps.logger),
          pendingPrompts: new Map(),
          pendingInbox: new Map(),
        };
        try {
          session.listener = await startCollabListener({
            address: resolved.address,
            port: request.port,
            certificatePem: certificate.certificatePem,
            privateKeyPem: certificate.privateKeyPem,
            backend: this.backendFor(session),
            coeditScript: (await this.deps.loadCoeditScript?.().catch(() => null)) ?? null,
            limiter: session.limiter,
            onError: (error) => this.deps.logger.warn("[collab] request failed", error),
          });
        } catch (error) {
          this.error = listenError(error, request.port);
          this.deps.logger.warn(`[collab] ${this.error}`);
          return this.getState(windowId);
        }
        session.url = formatRemoteControlUrl(resolved.address, session.listener.port);
        session.pairing.start(now);
        this.session = session;
        this.deps.logger.info(`[collab] sharing started on a ${resolved.kind} address, port ${session.listener.port}`);
        return this.getState(windowId);
      } catch (error) {
        this.deps.logger.warn("[collab] could not start", error);
        this.error = "Sharing could not start.";
        return this.getState(windowId);
      } finally {
        this.starting = false;
        this.emit();
      }
    });
  }

  /** Ends the session: the listener, the guest's requests and every waiting prompt. */
  stop(reason = "The host stopped sharing."): Promise<void> {
    return this.serialize(async () => {
      await this.endSession(reason);
    });
  }

  private async endSession(reason: string): Promise<void> {
    const session = this.session;
    if (!session) return;
    this.session = null;
    this.endedReason = reason;
    session.view.set({ task: null, feed: [], ended: reason, doc: null, participants: [] });
    session.doc.close(reason);
    // Let waiting guest requests answer with the reason before the connections close.
    await new Promise((resolve) => setTimeout(resolve, 100));
    for (const guest of session.guests) guest.abort.abort();
    for (const [actionId, pending] of session.pendingPrompts) {
      clearTimeout(pending.timer);
      session.pendingPrompts.delete(actionId);
      pending.resolve({ outcome: "failed", message: "The host stopped sharing." });
    }
    for (const pending of session.pendingInbox.values()) {
      pending.resolve({ outcome: "failed", message: "The host stopped sharing." });
    }
    await this.inboxStaging.discardSession(session.id);
    await session.listener?.close();
    this.deps.logger.info("[collab] sharing ended");
    this.emit();
  }

  /** The sharing window grants or withdraws prompts for one connected guest only. */
  setAllowPrompts(windowId: number, guestId: string, allow: boolean): Promise<CollabState | null> {
    return this.serialize(async () => {
      const session = this.session;
      if (!session || session.windowId !== windowId) return null;
      const guest = session.guests.find((candidate) => candidate.id === guestId);
      if (!guest) return null;
      guest.role = allow === true ? "contributor" : "commenter";
      this.refreshView(session);
      this.emit();
      return null;
    });
  }

  /** The sharing window sets one connected guest's role; it applies from the guest's next request. */
  setGuestRole(windowId: number, guestId: string, role: CollabGuestRole): Promise<CollabState | null> {
    return this.serialize(async () => {
      const session = this.session;
      if (!session || session.windowId !== windowId) return null;
      const guest = session.guests.find((candidate) => candidate.id === guestId);
      if (!guest) return null;
      guest.role = role;
      // A viewer leaves the shared text: its waiting co-edit state is dropped like a guest who left.
      if (role === "viewer") session.doc.removeGuest(guest.id);
      this.deps.logger.info(`[collab] guest role set to ${role}`);
      this.refreshView(session);
      this.emit();
      return null;
    });
  }

  /** The host writes into the people thread (only the sharing window). */
  postHostMessage(windowId: number, text: string): boolean {
    const session = this.session;
    if (!session || session.windowId !== windowId) return false;
    this.addFeed(session, "comment", text, COLLAB_HOST_NAME, COLLAB_MENTION_HOST);
    return true;
  }

  /**
   * Revokes one guest (the exact authenticated device id) at once. Without a guest id every guest is
   * removed. The other guests, sharing and the co-edited file continue while any guest remains.
   */
  removeGuest(windowId?: number, guestId?: string): Promise<void> {
    return this.serialize(async () => {
      const session = this.session;
      if (!session || (windowId !== undefined && session.windowId !== windowId)) return;
      const targets = session.guests.filter((guest) => guestId === undefined || guest.id === guestId);
      if (targets.length === 0) return;
      for (const guest of targets) await this.dropGuest(session, guest);
      this.deps.logger.info(`[collab] ${targets.length === 1 ? "guest" : "guests"} removed`);
      this.emit();
    });
  }

  private async dropGuest(session: Session, guest: Guest): Promise<void> {
    session.guests = session.guests.filter((candidate) => candidate !== guest);
    guest.abort.abort();
    session.doc.removeGuest(guest.id);
    for (const [actionId, pending] of session.pendingPrompts) {
      if (pending.guestId !== guest.id) continue;
      clearTimeout(pending.timer);
      session.pendingPrompts.delete(actionId);
      pending.resolve({ outcome: "failed", message: "You are no longer in this session." });
    }
    for (const [requestId, pending] of session.pendingInbox) {
      if (pending.guestId !== guest.id) continue;
      pending.resolve({ outcome: "failed", message: "You are no longer in this session." });
      await this.inboxStaging.discardRequest(session.id, requestId);
    }
    if (session.guests.length === 0) {
      // The last guest left: the co-edited file closes and a fresh invitation opens.
      session.doc.close("The guest left the session.");
      session.pairing.start(this.deps.now());
    }
    this.refreshView(session);
  }

  /** A fresh single-use code, while the session has room for another guest. */
  renewCode(): Promise<void> {
    return this.serialize(async () => {
      const session = this.session;
      if (!session || session.guests.length >= COLLAB_MAX_GUESTS) return;
      session.pairing.start(this.deps.now());
      this.emit();
    });
  }

  /** The sharing window's projection; reports from any other window are ignored. */
  publishTask(windowId: number, report: CollabTaskReport): void {
    const session = this.session;
    if (!session || session.windowId !== windowId || report.sessionId !== session.id) return;
    session.task = report.view;
    this.refreshView(session);
    if (!report.view) {
      void this.stop("The shared task can no longer be read on the host's Mac.");
    }
  }

  // ── Co-editing (specs/collab-coediting.md): only the sharing window, only the current doc ──

  private docCommand(windowId: number, run: (session: Session) => boolean): boolean {
    const session = this.session;
    if (!session || session.windowId !== windowId || !run(session)) return false;
    this.refreshView(session);
    this.emit();
    return true;
  }

  openDoc(windowId: number, input: unknown): boolean {
    return this.docCommand(windowId, (session) => session.doc.hostOpen(session.id, input));
  }

  closeDoc(windowId: number, input: unknown): void {
    this.docCommand(windowId, (session) => session.doc.hostClose(session.id, input));
  }

  docToGuest(windowId: number, input: unknown): boolean {
    const session = this.session;
    if (!session || session.windowId !== windowId) return false;
    const hadDoc = session.doc.current() !== null;
    const sent = session.doc.hostSend(session.id, input);
    // A refused message closed the document: both sides learn it through the state.
    if (!sent && hadDoc && session.doc.current() === null) {
      this.refreshView(session);
      this.emit();
    }
    return sent;
  }

  /** The sharing window's answer to one inbox upload; only the current session's window counts. */
  resolveInboxHold(windowId: number, result: CollabInboxHoldResult): void {
    const session = this.session;
    if (!session || session.windowId !== windowId) return;
    const pending = session.pendingInbox.get(result.requestId);
    if (!pending) return;
    pending.resolve({
      outcome: result.outcome,
      ...(result.code ? { code: result.code } : {}),
      ...(result.message ? { message: result.message } : {}),
    });
  }

  private async holdGuestInbox(
    session: Session,
    identity: CollabGuestIdentity,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<{ ok: true } | { ok: false; status: 400 | 410 | 413 | 429 | 503; message: string }> {
    if (this.session !== session) return { ok: false, status: 410, message: "The host stopped sharing." };
    const guest = session.guests.find((candidate) => candidate.id === identity.id);
    if (!guest) return { ok: false, status: 410, message: "The host stopped sharing." };
    const parsed = collabInboxGuestBodySchema.safeParse(body);
    if (!parsed.success) return { ok: false, status: 400, message: "That request is not valid." };
    const now = this.deps.now();
    guest.postTimes = guest.postTimes.filter((at) => at > now - 60_000);
    if (guest.postTimes.length >= COLLAB_MAX_POSTS_PER_MINUTE) {
      return { ok: false, status: 429, message: "Slow down: at most 30 messages a minute." };
    }
    const decoded: Array<{ name: string; mediaType: string; bytes: number; data: Buffer }> = [];
    for (const file of parsed.data.files ?? []) {
      const data = decodeInboxBase64(file.dataBase64);
      if (!data) return { ok: false, status: 400, message: "That request is not valid." };
      const mediaType = normalizeCollabInboxMediaType(file.mediaType);
      const actual = collabInboxImageMediaType(data);
      if (mediaType.startsWith("image/")) {
        if (!actual || actual !== mediaType) {
          return { ok: false, status: 400, message: "Images must be PNG, JPEG, GIF or WebP, and the file must match its type." };
        }
      } else if (actual) {
        return { ok: false, status: 400, message: "Images must be PNG, JPEG, GIF or WebP." };
      }
      decoded.push({ name: file.name, mediaType, bytes: data.length, data });
    }
    const requestBytes = decoded.reduce((sum, file) => sum + file.data.length, 0);
    if (requestBytes > COLLAB_INBOX_MAX_REQUEST_BYTES) {
      return { ok: false, status: 413, message: "The request is larger than 10 MB." };
    }
    guest.postTimes.push(now);
    const requestId = randomUUID();
    let staged;
    try {
      staged = await this.inboxStaging.stage(session.id, requestId, decoded);
    } catch (error) {
      this.deps.logger.warn("[collab] inbox staging failed", error);
      return { ok: false, status: 503, message: "The request could not be received." };
    }
    const upload: CollabInboxUpload = {
      requestId,
      sessionId: session.id,
      taskId: session.taskId,
      guestId: guest.id,
      guest: guest.name,
      text: parsed.data.text,
      files: staged,
    };
    const answer = await new Promise<InboxHoldAnswer>((resolve) => {
      let pending: PendingInboxHold | null = null;
      const finish = (result: InboxHoldAnswer) => {
        if (!pending || session.pendingInbox.get(requestId) !== pending) return;
        session.pendingInbox.delete(requestId);
        if (result.outcome !== "held") this.deps.cancelInboxUpload?.(session.windowId, { requestId, sessionId: session.id });
        clearTimeout(pending.timer);
        if (signal && pending.onAbort) signal.removeEventListener("abort", pending.onAbort);
        resolve(result);
      };
      const onAbort = () => {
        finish({ outcome: "failed", message: "The guest stopped uploading." });
      };
      const timer = setTimeout(
        () => finish({ outcome: "failed", message: "The host's window did not take the request." }),
        this.deps.inboxHoldTimeoutMs ?? COLLAB_INBOX_HOLD_TIMEOUT_MS,
      );
      pending = { guestId: guest.id, requestId, fileIds: staged.map((file) => file.fileId), timer, signal, onAbort, resolve: finish };
      session.pendingInbox.set(requestId, pending);
      // Register the pending request before handing it to the window: a removal or stop that
      // follows the event immediately must be able to cancel it.
      if (!(this.deps.sendInboxUpload?.(session.windowId, upload) ?? false)) {
        finish({ outcome: "failed", message: "The host's window did not take the request." });
        return;
      }
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
    });
    await this.inboxStaging.discardRequest(session.id, requestId);
    if (answer.outcome === "held") return { ok: true };
    const status = inboxStatusFor(answer);
    return { ok: false, status: status === 200 ? 503 : status, message: answer.message ?? "The host did not take the request." };
  }

  resolvePrompt(windowId: number, result: CollabGuestPromptResult): void {
    const session = this.session;
    if (!session || session.windowId !== windowId) return;
    const pending = session.pendingPrompts.get(result.actionId);
    if (!pending) return;
    session.pendingPrompts.delete(result.actionId);
    clearTimeout(pending.timer);
    pending.resolve({ outcome: result.outcome, ...(result.message ? { message: result.message } : {}) });
  }

  forgetWindow(windowId: number): void {
    if (this.session?.windowId === windowId) void this.stop("The window that shared the task closed.");
  }

  /** Housekeeping: the time limit, a vanished address and pairing expiry. */
  tick(): Promise<void> {
    return this.serialize(async () => {
      const session = this.session;
      if (!session) return;
      const now = this.deps.now();
      if (now >= session.endsAt) {
        await this.endSession("Sharing ended after 8 hours.");
        return;
      }
      if (!this.deps.listInterfaces().some((option) => option.address === session.address)) {
        await this.endSession("The network address went away.");
        return;
      }
      this.emit();
    });
  }

  shutdown(): Promise<void> {
    return this.stop("Orvlet quit.");
  }

  // ── The guest API of one session ──

  private backendFor(session: Session): CollabHttpBackend {
    const active = () => this.session === session;
    /** The connected guest an authenticated identity names (gone after leave or removal). */
    const connected = (identity: CollabGuestIdentity) =>
      active() ? session.guests.find((guest) => guest.id === identity.id) : undefined;
    const gone = AbortSignal.abort();
    return {
      now: () => this.deps.now(),
      view: session.view as VersionedValue<CollabSharedView>,
      viewFor: (identity, shared) => {
        const role = connected(identity)?.role ?? "viewer";
        return {
          ...shared,
          // A viewer does not join the shared text.
          doc: role === "viewer" ? null : shared.doc,
          canPrompt: role === "contributor" && session.task?.acceptsPrompt === true,
          role,
          you: identity.id,
        };
      },
      roleOf: (identity) => connected(identity)?.role ?? null,
      attachment: (identity, id) => (connected(identity) ? (session.attachments.get(id) ?? null) : null),
      guestSignal: (identity) => connected(identity)?.abort.signal ?? gone,
      join: (input) =>
        this.serialize(async () => {
          if (!active()) return { ok: false as const, reason: "noSession" as const };
          // At capacity no code is checked and no token is issued.
          if (session.guests.length >= COLLAB_MAX_GUESTS) return { ok: false as const, reason: "full" as const };
          const attempt = session.pairing.attempt(input.code, input.source, this.deps.now());
          if (!attempt.ok) {
            if (attempt.reason === "exhausted" || attempt.reason === "expired") this.emit();
            return attempt;
          }
          const issued = issueDeviceToken();
          const requested = normalizeRemoteDeviceName(input.name?.slice(0, 200), deriveRemoteDeviceName(input.userAgent));
          const name = distinctName(requested, session.guests);
          session.guests = [
            ...session.guests,
            {
              id: issued.deviceId,
              name,
              tokenHash: issued.tokenHash,
              joinedAt: this.deps.now(),
              abort: new AbortController(),
              role: COLLAB_DEFAULT_GUEST_ROLE,
              postTimes: [],
            },
          ];
          this.refreshView(session);
          this.deps.logger.info(`[collab] guest joined (${session.guests.length} of ${COLLAB_MAX_GUESTS})`);
          this.emit();
          return { ok: true as const, token: issued.token, guest: { id: issued.deviceId, name } };
        }),
      authenticate: (authorization): CollabGuestIdentity | null => {
        if (!active() || session.guests.length === 0) return null;
        const guest = verifyDeviceToken(authorization, session.guests);
        return guest ? { id: guest.id, name: guest.name } : null;
      },
      post: (identity, kind, text, attachment) => {
        const guest = connected(identity);
        if (!guest) return { ok: false, status: 410, message: "The host stopped sharing." };
        if (guest.role === "viewer") return { ok: false, status: 403, message: VIEWER_REFUSAL };
        const now = this.deps.now();
        guest.postTimes = guest.postTimes.filter((at) => at > now - 60_000);
        if (guest.postTimes.length >= COLLAB_MAX_POSTS_PER_MINUTE) {
          return { ok: false, status: 429, message: "Slow down: at most 30 messages a minute." };
        }
        guest.postTimes.push(now);
        const entry = this.addFeed(session, kind, text, guest.name, guest.id, kind === "comment" ? attachment : undefined);
        this.deps.logger.info(`[collab] guest ${kind} received`);
        // Restrained AI participation: only a message that mentions the AI reaches the model.
        if (kind !== "comment" || !entry.mentions?.includes(COLLAB_MENTION_AI)) return { ok: true };
        if (guest.role !== "contributor") {
          this.deps.logger.info("[collab] guest AI mention refused (not a contributor)");
          return { ok: true, ai: Promise.resolve({ outcome: "refused" as const, message: CONTRIBUTORS_ONLY }) };
        }
        return { ok: true, ai: this.guestPrompt(session, identity, text, attachment, false) };
      },
      prompt: (identity, text) => this.guestPrompt(session, identity, text),
      inbox: (identity, body, signal) => this.holdGuestInbox(session, identity, body, signal),
      doc: session.doc,
      postDoc: (identity, body) =>
        connected(identity)?.role === "viewer"
          ? { ok: false, status: 403, message: VIEWER_REFUSAL }
          : connected(identity)
          ? session.doc.guestPost(
              body,
              (payload) => this.deps.sendDocToHost?.(session.windowId, { sessionId: session.id, ...payload }) ?? false,
              identity.id,
            )
          : { ok: false, status: 410, message: "The host stopped sharing." },
      leave: (identity) => {
        void this.serialize(async () => {
          const guest = connected(identity);
          if (!guest) return;
          await this.dropGuest(session, guest);
          this.deps.logger.info("[collab] guest left");
          this.emit();
        });
      },
    };
  }

  private addFeed(
    session: Session,
    kind: CollabFeedEntry["kind"],
    text: string,
    guestName: string,
    authorId?: string,
    attachment?: CollabAttachment,
  ): CollabFeedEntry {
    // Mentions are resolved against the people connected now; the author does not mention itself.
    const participants = session.guests.filter((guest) => guest.id !== authorId);
    const mentions = kind === "comment" ? parseCollabMentions(text, participants).filter((id) => id !== authorId) : [];
    const entry: CollabFeedEntry = {
      id: session.nextFeedId++,
      kind,
      guest: guestName,
      text,
      at: this.deps.now(),
      ...(authorId ? { authorId } : {}),
      ...(mentions.length > 0 ? { mentions } : {}),
      ...(attachment ? { attachment: this.keepAttachment(session, attachment) } : {}),
    };
    session.feed = [...session.feed, entry].slice(-COLLAB_MAX_FEED);
    this.refreshView(session);
    this.emit();
    return entry;
  }

  /** Stores an attachment's content (the oldest drops past the limit) and returns what views show. */
  private keepAttachment(session: Session, attachment: CollabAttachment): CollabAttachmentMeta {
    const id = randomUUID();
    session.attachments.set(id, attachment);
    while (session.attachments.size > COLLAB_MAX_ATTACHMENTS) {
      const oldest = session.attachments.keys().next().value;
      if (oldest === undefined) break;
      session.attachments.delete(oldest);
    }
    // Entries whose content dropped say so.
    session.feed = session.feed.map((entry) =>
      entry.attachment && entry.attachment.available && !session.attachments.has(entry.attachment.id)
        ? { ...entry, attachment: { ...entry.attachment, available: false } }
        : entry,
    );
    return { id, name: attachment.name, mediaType: attachment.mediaType, chars: attachment.text.length, available: true };
  }

  /** The text of an attachment for the host's dialog (Copy), or null once it dropped. */
  attachmentText(windowId: number, id: string): string | null {
    const session = this.session;
    if (!session || session.windowId !== windowId) return null;
    return session.attachments.get(id)?.text ?? null;
  }

  private async guestPrompt(
    session: Session,
    identity: CollabGuestIdentity,
    text: string,
    attachment?: CollabAttachment,
    recordInFeed = true,
  ): Promise<PromptAnswer> {
    const refuse = (message: string): PromptAnswer => {
      this.deps.logger.info("[collab] guest prompt refused");
      return { outcome: "refused", message };
    };
    const guest = this.session === session ? session.guests.find((candidate) => candidate.id === identity.id) : undefined;
    if (!guest) return { outcome: "failed", message: "The host stopped sharing." };
    // Checked here and again by the sharing window against the live task and this guest's grant.
    if (guest.role !== "contributor") return refuse("The host has not allowed you to send prompts.");
    if (!session.task?.acceptsPrompt) return refuse("The task is busy. Suggest the prompt instead.");
    const actionId = randomUUID();
    const guestName = guest.name;
    const answer = await new Promise<PromptAnswer>((resolve) => {
      const timer = setTimeout(() => {
        session.pendingPrompts.delete(actionId);
        resolve({ outcome: "failed", message: "The host's Mac did not answer. Try again later." });
      }, COLLAB_PROMPT_TIMEOUT_MS);
      session.pendingPrompts.set(actionId, { guestId: guest.id, timer, resolve });
      const sent = this.deps.sendGuestPrompt(session.windowId, {
        actionId,
        sessionId: session.id,
        taskId: session.taskId,
        text,
        guestId: guest.id,
        guest: guestName,
        ...(attachment ? { attachment } : {}),
      });
      if (!sent) {
        clearTimeout(timer);
        session.pendingPrompts.delete(actionId);
        resolve({ outcome: "failed", message: "The host's window is not available." });
      }
    });
    this.deps.logger.info(`[collab] guest prompt outcome=${answer.outcome}`);
    // An `@AI` message is already in the thread; only the explicit prompt route adds a "sent" entry.
    if (answer.outcome === "done" && recordInFeed && this.session === session) this.addFeed(session, "prompt", text, guestName, guest.id);
    return answer;
  }
}
