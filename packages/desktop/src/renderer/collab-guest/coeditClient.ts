// The guest side of co-editing (specs/collab-coediting.md, "Guest page /coedit"), independent of the
// page: it long-polls the host's messages, keeps a Yjs replica (CoeditPeer) and posts its own
// messages. Bundled into the guest's coedit.js; tests drive it over HTTPS in Node.
import { CoeditPeer, coeditFromBase64, coeditToBase64, type CoeditUser } from "@orvlet/shared/collab-coedit-peer";
import {
  COLLAB_COEDIT_MAX_BODY_BYTES,
  COLLAB_COEDIT_MAX_MESSAGES_PER_POST,
  COLLAB_COEDIT_RELAY_FAILED,
  type CollabDocPoll,
} from "@orvlet/shared/collab-coedit-limits";

export interface CoeditTransport {
  get(path: string, signal: AbortSignal): Promise<{ status: number; body: unknown }>;
  post(path: string, body: unknown): Promise<{ status: number; body: unknown }>;
}

export interface CoeditClientEvents {
  /** A new replica (a newly shared file or a resync); bind the view to it. */
  onPeer?(peer: CoeditPeer, doc: { docId: string; name: string }): void;
  /** Co-editing ended (or no file is shared). */
  onEnded?(reason: string | null): void;
  onStatus?(text: string): void;
}

/** How long outgoing messages are gathered before one post (keeps the guest under the post limit). */
export const COEDIT_FLUSH_MS = 60;
/** Characters of base64 in one post, below the 1 MiB body limit with room for the JSON around it. */
const POST_PAYLOAD_BUDGET = COLLAB_COEDIT_MAX_BODY_BYTES - 16 * 1024;

export class CoeditGuestClient {
  peer: CoeditPeer | null = null;
  private doc: { docId: string; name: string } | null = null;
  private seq: number | null = null;
  private outgoing: string[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private posting: Promise<void> | null = null;

  constructor(
    private readonly transport: CoeditTransport,
    private readonly user: CoeditUser,
    private readonly events: CoeditClientEvents = {},
  ) {}

  private newPeer(doc: { docId: string; name: string }): void {
    this.peer?.destroy();
    this.outgoing = [];
    this.doc = doc;
    const peer = new CoeditPeer({
      user: this.user,
      send: (messages) => {
        if (this.peer !== peer) return;
        this.outgoing.push(...messages.map(coeditToBase64));
        this.scheduleFlush();
      },
    });
    this.peer = peer;
    this.events.onPeer?.(peer, doc);
    peer.start();
  }

  private end(reason: string | null): void {
    this.peer?.destroy();
    this.peer = null;
    this.doc = null;
    this.outgoing = [];
    this.events.onEnded?.(reason);
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, COEDIT_FLUSH_MS);
  }

  /** Sends what is queued, one post at a time; a failed post keeps its messages for the next one. */
  async flush(): Promise<void> {
    if (this.posting) {
      await this.posting;
      if (this.outgoing.length > 0) return this.flush();
      return;
    }
    const doc = this.doc;
    if (!doc || this.outgoing.length === 0) return;
    // One post stays under the body limit; a single message that could never fit is dropped.
    let count = 0;
    let size = 0;
    while (count < this.outgoing.length && count < COLLAB_COEDIT_MAX_MESSAGES_PER_POST && size + this.outgoing[count]!.length <= POST_PAYLOAD_BUDGET) {
      size += this.outgoing[count]!.length;
      count += 1;
    }
    if (count === 0) {
      // Messages are chunked below the limit, so this cannot happen in practice; never drop silently.
      this.end(COLLAB_COEDIT_RELAY_FAILED);
      return;
    }
    const batch = this.outgoing.splice(0, count);
    this.posting = (async () => {
      try {
        const reply = await this.transport.post("doc", { docId: doc.docId, messages: batch });
        if (reply.status === 200) return;
        if (reply.status === 409 || reply.status === 410 || reply.status === 401) return; // the document or session is gone
        if (reply.status === 400 || reply.status === 413) {
          // Main refused the message: continuing would leave the two sides apart.
          this.end(COLLAB_COEDIT_RELAY_FAILED);
          return;
        }
        this.outgoing.unshift(...batch);
        this.events.onStatus?.(`Your edits could not be sent (${reply.status}); they are sent with your next change.`);
      } catch {
        this.outgoing.unshift(...batch);
        this.events.onStatus?.("Your edits could not be sent; they are sent with your next change.");
      } finally {
        this.posting = null;
      }
    })();
    await this.posting;
    if (this.outgoing.length > 0 && this.doc === doc) this.scheduleFlush();
  }

  /** One long-poll round: applies what the host sent. Returns false when the loop should stop. */
  async pollOnce(signal: AbortSignal): Promise<boolean> {
    const reply = await this.transport.get(`doc${this.seq === null ? "" : `?after=${this.seq}`}`, signal);
    if (reply.status === 401 || reply.status === 410) {
      this.end("You are no longer in this session.");
      return false;
    }
    if (reply.status !== 200) throw new Error(`The host answered ${reply.status}.`);
    const poll = reply.body as CollabDocPoll;
    if (!poll.doc) {
      // Nothing shared: wait (long-poll) for the next change after this sequence number.
      if (this.doc || this.seq === null) this.end(poll.ended ?? null);
      this.seq = poll.seq;
      return true;
    }
    if (!this.doc || this.doc.docId !== poll.doc.docId) {
      // A newly shared file: start from everything the host queued for it.
      // The next poll (without `after`) returns everything the host queued for it.
      this.seq = null;
      this.newPeer(poll.doc);
      return true;
    }
    if (poll.resync) {
      this.seq = null;
      this.newPeer(poll.doc);
      return true;
    }
    this.seq = poll.seq;
    if (poll.messages.length > 0) this.peer?.receive(poll.messages.map(coeditFromBase64));
    return true;
  }

  /** Polls until the signal aborts or the session ends; network errors wait 2 s (at most 3 in a row). */
  async run(signal: AbortSignal): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      try {
        if (!(await this.pollOnce(signal))) return;
        failures = 0;
      } catch {
        if (signal.aborted) return;
        failures += 1;
        this.events.onStatus?.("The connection to the host was interrupted.");
        if (failures >= 3) {
          this.end("The connection to the host was lost.");
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 2_000));
      }
    }
  }

  destroy(): void {
    if (this.flushTimer !== null) clearTimeout(this.flushTimer);
    this.peer?.destroy();
    this.peer = null;
  }
}
