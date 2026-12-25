// The co-editing relay of one sharing session in Main (specs/collab-coediting.md, "Main (relay
// only)", and specs/collab-coediting-multi-guest-row1247.md): which file is open (id and base name), a
// bounded broadcast outbox of the host's y-protocols messages with sequence numbers (each guest polls
// with its own cursor, so no guest consumes another's messages), and one token bucket per guest for
// its posts. Main never decodes the messages and holds no document. Electron-free.
import {
  collabDocCloseSchema,
  collabDocMessagesSchema,
  collabDocOpenSchema,
  collabDocPostBodySchema,
  COLLAB_COEDIT_RELAY_FAILED,
  COLLAB_COEDIT_STOPPED,
  COLLAB_COEDIT_MAX_MESSAGES_PER_POLL,
  COLLAB_COEDIT_OUTBOX_MAX_BYTES,
  COLLAB_COEDIT_OUTBOX_MAX_MESSAGES,
  COLLAB_COEDIT_POSTS_PER_SECOND,
  type CollabDocPoll,
} from "@orvlet/shared";
import { VersionedValue } from "../remoteControl/remoteControlVersioned.js";

const POST_BURST = COLLAB_COEDIT_POSTS_PER_SECOND * 2;
/** Post buckets kept at once; more than the guest limit, so an evicted bucket is never a live guest's. */
const MAX_BUCKETS = 16;
/** The key of callers that do not name a guest (a single-guest caller). */
const DEFAULT_GUEST = "";

export class CollabDocRelay {
  private doc: { docId: string; name: string } | null = null;
  private ended: string | null = null;
  /** `except` is the guest a relayed message came from; it is not sent back to that guest. */
  private outbox: { seq: number; message: string; except: string | null }[] = [];
  private outboxBytes = 0;
  /** The oldest sequence number a guest can still continue from (older means resync). */
  private baseSeq = 1;
  private nextSeq = 1;
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  /** Guests whose next poll answers `resync` (the host refused one of their updates). */
  private readonly forcedResync = new Set<string>();
  /** Wakes long-polls; its value is the last sequence number and the open doc. */
  readonly signal = new VersionedValue<{ seq: number; docId: string | null; ended: string | null }>({ seq: 0, docId: null, ended: null });

  constructor(
    private readonly now: () => number,
    private readonly logger?: { info: (...args: unknown[]) => void },
  ) {}

  current(): { docId: string; name: string } | null {
    return this.doc;
  }

  /** Why the last document closed (null while one is open or none was). */
  endedReason(): string | null {
    return this.doc ? null : this.ended;
  }

  open(docId: string, name: string): void {
    this.doc = { docId, name };
    this.ended = null;
    this.forcedResync.clear();
    // A new sequence number wakes every waiting poll with the change.
    this.nextSeq += 1;
    this.clearOutbox();
    this.wake();
  }

  close(reason: string): void {
    if (!this.doc) return;
    this.doc = null;
    this.ended = reason;
    this.forcedResync.clear();
    this.nextSeq += 1;
    this.clearOutbox();
    this.wake();
  }

  /** The host refused an update of this guest: its next poll (and the waiting one) answers resync. */
  forceResync(guestId: string): void {
    if (!this.doc) return;
    this.forcedResync.add(guestId);
    while (this.forcedResync.size > MAX_BUCKETS) this.forcedResync.delete(this.forcedResync.values().next().value!);
    // Wakes waiting polls; the others answer what they would have answered anyway.
    this.signal.set({ ...this.signal.get().value });
  }

  private clearOutbox(): void {
    this.outbox = [];
    this.outboxBytes = 0;
    this.baseSeq = this.nextSeq;
  }

  private wake(): void {
    this.signal.set({ seq: this.nextSeq - 1, docId: this.doc?.docId ?? null, ended: this.ended });
  }

  /** Queues the host's messages for the guests; an overflow clears the outbox (stale cursors resync). */
  enqueue(docId: string, messages: string[], except: string | null = null): boolean {
    if (!this.doc || this.doc.docId !== docId) return false;
    for (const message of messages) {
      if (this.outbox.length + 1 > COLLAB_COEDIT_OUTBOX_MAX_MESSAGES || this.outboxBytes + message.length > COLLAB_COEDIT_OUTBOX_MAX_BYTES) {
        this.nextSeq += 1;
        this.clearOutbox();
      }
      this.outbox.push({ seq: this.nextSeq, message, except });
      this.outboxBytes += message.length;
      this.nextSeq += 1;
    }
    this.wake();
    return true;
  }

  // ── Requests of the sharing window (validated here; the controller checks the window) ──

  hostOpen(sessionId: string, input: unknown): boolean {
    const parsed = collabDocOpenSchema.safeParse(input);
    if (!parsed.success || parsed.data.sessionId !== sessionId) return false;
    this.open(parsed.data.docId, parsed.data.name);
    this.logger?.info("[collab] co-editing started");
    return true;
  }

  hostClose(sessionId: string, input: unknown): boolean {
    const parsed = collabDocCloseSchema.safeParse(input);
    if (!parsed.success || parsed.data.sessionId !== sessionId || this.doc?.docId !== parsed.data.docId) return false;
    this.close(parsed.data.reason ?? COLLAB_COEDIT_STOPPED);
    this.logger?.info("[collab] co-editing ended");
    return true;
  }

  /**
   * The host's messages for the guest. A message Main cannot relay ends co-editing for both sides
   * rather than letting them drift apart (specs/collab-coediting.md, "A message Main refuses").
   */
  hostSend(sessionId: string, input: unknown): boolean {
    const parsed = collabDocMessagesSchema.safeParse(input);
    if (parsed.success && parsed.data.sessionId === sessionId && this.doc?.docId === parsed.data.docId) {
      if (parsed.data.resyncGuestId !== undefined) this.forceResync(parsed.data.resyncGuestId);
      if (parsed.data.messages.length === 0) return true;
    }
    if (
      parsed.success &&
      parsed.data.sessionId === sessionId &&
      this.enqueue(parsed.data.docId, parsed.data.messages, parsed.data.exceptGuestId ?? null)
    )
      return true;
    if (this.doc) {
      this.close(COLLAB_COEDIT_RELAY_FAILED);
      this.logger?.info("[collab] co-editing ended: a message could not be relayed");
    }
    return false;
  }

  /**
   * A guest's POST /doc: validation, the open doc and that guest's post limit; `deliver` hands it to
   * the sharing window. `guestId` is the authenticated guest, never a value from the body.
   */
  guestPost(
    body: unknown,
    deliver: (payload: { docId: string; messages: string[]; guestId?: string }) => boolean,
    guestId: string = DEFAULT_GUEST,
  ): { ok: true } | { ok: false; status: 400 | 409 | 429 | 503; message: string } {
    const parsed = collabDocPostBodySchema.safeParse(body);
    if (!parsed.success) return { ok: false, status: 400, message: "That co-editing message is not valid." };
    if (!this.doc || this.doc.docId !== parsed.data.docId) return { ok: false, status: 409, message: "No file is shared for co-editing right now." };
    if (!this.allowPost(guestId)) return { ok: false, status: 429, message: "Too many co-editing messages. Slow down." };
    const payload = { docId: this.doc.docId, messages: parsed.data.messages, ...(guestId ? { guestId } : {}) };
    if (!deliver(payload)) return { ok: false, status: 503, message: "The host's window is not available." };
    return { ok: true };
  }

  /**
   * What the poll of `guestId` after `after` gets now (see the spec for `resync`). Reading never
   * removes anything: the cursor is the guest's own. Messages relayed from this guest are skipped.
   */
  poll(after: number | null, guestId: string = DEFAULT_GUEST): CollabDocPoll {
    const last = this.nextSeq - 1;
    const base = { doc: this.doc, seq: last, ended: this.doc ? null : this.ended };
    if (!this.doc) return { ...base, messages: [], resync: false };
    if (this.forcedResync.delete(guestId)) return { ...base, messages: [], resync: true };
    if (after !== null && (after > last || after < this.baseSeq - 1)) return { ...base, messages: [], resync: true };
    const from = after === null ? this.baseSeq : after + 1;
    const messages: string[] = [];
    let seq = Math.max(after ?? this.baseSeq - 1, this.baseSeq - 1);
    for (const entry of this.outbox) {
      if (entry.seq < from) continue;
      if (messages.length >= COLLAB_COEDIT_MAX_MESSAGES_PER_POLL) break;
      seq = entry.seq;
      if (entry.except === null || entry.except !== guestId) messages.push(entry.message);
    }
    return { ...base, seq, messages, resync: false };
  }

  /** Whether a poll after `after` has something to answer now. */
  hasNews(after: number | null, guestId: string = DEFAULT_GUEST): boolean {
    return after === null || after !== this.nextSeq - 1 || this.forcedResync.has(guestId);
  }

  /** A guest's post allowance (a token bucket of its own per authenticated guest). */
  allowPost(guestId: string = DEFAULT_GUEST): boolean {
    const now = this.now();
    const bucket = this.buckets.get(guestId) ?? { tokens: POST_BURST, at: now };
    const tokens = Math.min(POST_BURST, bucket.tokens + ((now - bucket.at) / 1000) * COLLAB_COEDIT_POSTS_PER_SECOND);
    const allowed = tokens >= 1;
    this.buckets.delete(guestId);
    this.buckets.set(guestId, { tokens: allowed ? tokens - 1 : tokens, at: now });
    while (this.buckets.size > MAX_BUCKETS) this.buckets.delete(this.buckets.keys().next().value!);
    return allowed;
  }

  /** Forgets the per-guest state of a guest who left or was removed. */
  removeGuest(guestId: string): void {
    this.buckets.delete(guestId);
    this.forcedResync.delete(guestId);
  }
}
