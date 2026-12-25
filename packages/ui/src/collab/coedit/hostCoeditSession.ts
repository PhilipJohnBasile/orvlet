// The host's side of a co-edited file (specs/collab-coediting.md, "Ownership and event order", "No
// amplification", "Who wrote what" and "Host checks on guest messages"): the one Y.Doc of the shared
// file in the sharing window, its awareness, the messages to and from Main, the answer policy for the
// guest's sync requests, the guest-name overwrite, the cursor check and the size limits. The file
// editor binds its CodeMirror view to `peer.text` with y-codemirror.next. With several guests
// (specs/collab-coediting-multi-guest-row1247.md) this one Y.Doc is the hub: every guest's checked
// changes and awareness are relayed to the other guests, each awareness client id belongs to the
// authenticated guest that introduced it, and coalesced sync requests are answered from the least
// advanced state vector. No React here.
import {
  awarenessProtocol,
  CoeditPeer,
  coeditFromBase64,
  coeditToBase64,
  Y,
  type CoeditRejection,
  type CoeditStructRange,
} from "@orvlet/shared/collab-coedit-peer";
import {
  COLLAB_COEDIT_MAX_MESSAGES_PER_POST,
  COLLAB_COEDIT_MAX_TEXT_CHARS,
  COLLAB_COEDIT_STOPPED,
  COLLAB_COEDIT_SYNC_ANSWER_BUDGET_BYTES,
  COLLAB_COEDIT_SYNC_ANSWER_INTERVAL_MS,
  COLLAB_COEDIT_TOO_LARGE,
  type CollabDocClose,
  type CollabDocMessages,
  type CollabDocOpen,
} from "@orvlet/shared";

export const HOST_COEDIT_COLOR = "#16a34a";
export const GUEST_COEDIT_COLOR = "#175cd3";
export const COEDIT_ANSWER_BUDGET_NOTICE = "The guest is asking for the file too often.";

export interface HostCoeditBridge {
  openCollabDoc(request: CollabDocOpen): Promise<boolean>;
  closeCollabDoc(request: CollabDocClose): void;
  sendCollabDocMessages(payload: CollabDocMessages): void;
}

export interface HostCoeditOptions {
  now?: () => number;
  /** A notice for the host's status row (the answer budget). */
  onNotice?(text: string): void;
  /** The guest changed the shared text for the first time. */
  onGuestEdit?(): void;
}

const MAX_TNAME_CHARS = 256;
/** Awareness client ids one guest may hold (a resync creates a new one); the oldest is dropped. */
export const MAX_AWARENESS_IDS_PER_GUEST = 4;
/** Yjs client ids one guest may own for its edits (each resync starts a new replica). */
export const MAX_EDIT_CLIENTS_PER_GUEST = 32;
/** Client ids retired from a guest's ownership stay unclaimable; at most this many are kept. */
const MAX_RETIRED_EDIT_CLIENTS = 256;
/** Guests whose sync requests can wait together (above the guest limit). */
const MAX_PENDING_VECTORS = 8;
/** The key of messages without an authenticated guest (single-guest callers). */
const NO_GUEST = "";

/** The component-wise least advanced of several Yjs state vectors (encoded), or null if none decodes. */
export function leastStateVector(vectors: readonly Uint8Array[]): Uint8Array | null {
  const decoded: Map<number, number>[] = [];
  for (const vector of vectors) {
    try {
      decoded.push(Y.decodeStateVector(vector));
    } catch {
      // An undecodable vector is ignored; its guest asks again.
    }
  }
  if (decoded.length === 0) return null;
  const least = new Map<number, number>();
  for (const [client, clock] of decoded[0]!) {
    const lowest = Math.min(clock, ...decoded.slice(1).map((vector) => vector.get(client) ?? 0));
    if (lowest > 0) least.set(client, lowest);
  }
  return Y.encodeStateVector(least);
}

function isIdJson(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value !== "object") return false;
  const { client, clock } = value as { client?: unknown; clock?: unknown };
  return Object.keys(value).every((key) => key === "client" || key === "clock") && Number.isInteger(client) && (client as number) >= 0 && Number.isInteger(clock) && (clock as number) >= 0;
}

/** A Yjs relative position as JSON (`Y.relativePositionToJSON`), and nothing else. */
export function isRelativePositionJson(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (!Object.keys(record).every((key) => ["type", "tname", "item", "assoc"].includes(key))) return false;
  if (!isIdJson(record.type) || !isIdJson(record.item)) return false;
  if (record.tname !== undefined && record.tname !== null && (typeof record.tname !== "string" || record.tname.length > MAX_TNAME_CHARS)) return false;
  return record.assoc === undefined || Number.isInteger(record.assoc);
}

/** The awareness `cursor` field the editor may draw, or undefined. */
export function sanitizeCoeditCursor(value: unknown): { anchor: unknown; head: unknown } | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { anchor, head } = value as { anchor?: unknown; head?: unknown };
  if (Object.keys(value).some((key) => key !== "anchor" && key !== "head")) return undefined;
  return isRelativePositionJson(anchor) && isRelativePositionJson(head) ? { anchor, head } : undefined;
}

export class HostCoeditSession {
  readonly peer: CoeditPeer;
  readonly undoManager: Y.UndoManager;
  /** Messages for Main in order; `except` is the guest a relayed message came from. */
  private outgoing: { message: string; except: string | undefined }[] = [];
  private flushQueued = false;
  private ended: string | null = null;
  private opened = false;
  private readonly now: () => number;
  private lastAnswerAt = Number.NEGATIVE_INFINITY;
  /** The latest waiting sync request of each guest. */
  private readonly pendingVectors = new Map<string, Uint8Array>();
  /** Awareness client id → the guest that introduced it. */
  private readonly awarenessOwners = new Map<number, string>();
  /** Yjs client id of shared-text edits → the guest that first added content under it. */
  private readonly editOwners = new Map<number, string>();
  /** Client ids nobody may claim: the host's (current and earlier) are in `hostClients`, these were retired. */
  private readonly retiredEditClients = new Set<number>();
  private readonly hostClients = new Set<number>();
  /** Guests this session has heard from or Main lists, for cleanup and the delivered-bytes budget. */
  private readonly guests = new Set<string>();
  /** The guest whose batch is being received, and whether one of its updates was refused. */
  private receivingGuest: string | undefined = undefined;
  private resyncRequested = false;
  /** Awareness ids changed by the batch being received, relayed once when the batch ends. */
  private awarenessRelay: { source: string; ids: Set<number> } | null = null;
  private answerTimer: ReturnType<typeof setTimeout> | null = null;
  private answered: { at: number; bytes: number }[] = [];
  /** Any change to the shared text came from the guest (specs/collab-coediting.md, "Who wrote what"). */
  guestEdited = false;
  refusedUpdates = 0;

  constructor(
    private readonly bridge: HostCoeditBridge,
    readonly sessionId: string,
    readonly docId: string,
    readonly name: string,
    initialText: string,
    private readonly guestName: (guestId?: string) => string,
    private readonly onEnded: (reason: string) => void,
    private readonly options: HostCoeditOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.peer = new CoeditPeer({
      user: { name: "Host", color: HOST_COEDIT_COLOR },
      send: (messages) => this.queue(messages),
      onRemoteAwareness: (clientIds, removed, source) => this.labelGuests(clientIds, removed, source),
      acceptAwareness: (clientId, source) => this.acceptAwareness(clientId, source ?? NO_GUEST),
      // A guest's checked change goes on to the other guests (not back to its sender).
      onRemoteUpdate: (messages, source, relayable) => {
        if (source !== undefined) this.queue(messages, relayable ? source : undefined);
      },
      acceptUpdate: (structs, source) => this.acceptUpdate(structs, source ?? NO_GUEST),
      onSyncStep1: (stateVector, source) => this.syncRequested(stateVector, source ?? NO_GUEST),
      onRejected: (reason) => this.rejected(reason),
    });
    this.hostClients.add(this.peer.doc.clientID);
    // The starting text is the host's own content: not undoable, not a guest edit.
    this.peer.doc.transact(() => this.peer.text.insert(0, initialText), { initial: true });
    this.undoManager = new Y.UndoManager(this.peer.text);
    this.peer.text.observe((event) => {
      if (event.transaction.origin !== this.peer.remoteOrigin || this.guestEdited) return;
      this.guestEdited = true;
      this.options.onGuestEdit?.();
    });
  }

  /** Tells Main the file is open, then starts the exchange. False when Main refused it. */
  async start(): Promise<boolean> {
    const opened = await this.bridge.openCollabDoc({ sessionId: this.sessionId, docId: this.docId, name: this.name });
    if (this.ended !== null) {
      if (opened) this.bridge.closeCollabDoc({ sessionId: this.sessionId, docId: this.docId, reason: this.ended });
      return false;
    }
    if (!opened) {
      this.finish("Main refused the document.");
      return false;
    }
    this.opened = true;
    this.peer.start();
    return true;
  }

  get active(): boolean {
    return this.ended === null;
  }

  private queue(messages: Uint8Array[], except?: string): void {
    if (this.ended !== null || messages.length === 0) return;
    this.outgoing.push(...messages.map((message) => ({ message: coeditToBase64(message), except })));
    if (this.flushQueued || !this.opened) return;
    this.flushQueued = true;
    queueMicrotask(() => this.flush());
  }

  private flush(): void {
    this.flushQueued = false;
    while (this.outgoing.length > 0 && this.ended === null) {
      // One batch holds consecutive messages for the same recipients, in order.
      const except = this.outgoing[0]!.except;
      let count = 0;
      while (count < this.outgoing.length && count < COLLAB_COEDIT_MAX_MESSAGES_PER_POST && this.outgoing[count]!.except === except) count += 1;
      const batch = this.outgoing.splice(0, count).map((entry) => entry.message);
      this.bridge.sendCollabDocMessages({
        sessionId: this.sessionId,
        docId: this.docId,
        messages: batch,
        ...(except ? { exceptGuestId: except } : {}),
      });
    }
  }

  /**
   * A guest asked what it lacks. At most one answer every 3 s and 16 MiB of answers per minute. Later
   * requests wait together: the latest vector of each guest is kept, and the one answer is computed
   * from their least advanced combination, so it holds everything each requesting guest lacks.
   */
  private syncRequested(stateVector: Uint8Array, guestKey: string): void {
    this.pendingVectors.delete(guestKey);
    this.pendingVectors.set(guestKey, stateVector);
    while (this.pendingVectors.size > MAX_PENDING_VECTORS) this.pendingVectors.delete(this.pendingVectors.keys().next().value!);
    this.scheduleAnswer();
  }

  private scheduleAnswer(): void {
    if (this.answerTimer !== null || this.ended !== null || this.pendingVectors.size === 0) return;
    const now = this.now();
    this.answered = this.answered.filter((entry) => entry.at > now - 60_000);
    const spent = this.answered.reduce((sum, entry) => sum + entry.bytes, 0);
    const waitInterval = this.lastAnswerAt + COLLAB_COEDIT_SYNC_ANSWER_INTERVAL_MS - now;
    const waitBudget = spent >= COLLAB_COEDIT_SYNC_ANSWER_BUDGET_BYTES ? this.answered[0]!.at + 60_000 - now : 0;
    if (waitBudget > 0) this.options.onNotice?.(COEDIT_ANSWER_BUDGET_NOTICE);
    const wait = Math.max(waitInterval, waitBudget);
    if (wait <= 0) {
      this.answerNow();
      return;
    }
    this.answerTimer = setTimeout(() => {
      this.answerTimer = null;
      this.scheduleAnswer();
    }, wait);
  }

  private answerNow(): void {
    const stateVector = leastStateVector([...this.pendingVectors.values()]);
    this.pendingVectors.clear();
    if (!stateVector || this.ended !== null) return;
    const at = this.now();
    this.lastAnswerAt = at;
    // Main broadcasts the answer to every connected guest: the budget counts what is delivered.
    this.answered.push({ at, bytes: this.peer.answerSyncStep1(stateVector) * Math.max(1, this.guests.size) });
  }

  private rejected(reason: CoeditRejection): void {
    this.refusedUpdates += 1;
    if (reason === "size") {
      this.stop(COLLAB_COEDIT_TOO_LARGE);
      return;
    }
    // A refused update is never silent: that guest is made to resync (once per received batch).
    if (this.receivingGuest !== undefined) this.resyncRequested = true;
  }

  /**
   * Messages from a guest (relayed by Main, which names the authenticated guest in `guestId`). Refused
   * ones are dropped; the size limits end co-editing.
   */
  receive(payload: CollabDocMessages): void {
    if (this.ended !== null || payload.sessionId !== this.sessionId || payload.docId !== this.docId) return;
    const decoded: Uint8Array[] = [];
    for (const message of payload.messages) {
      try {
        decoded.push(coeditFromBase64(message));
      } catch {
        this.refusedUpdates += 1;
      }
    }
    if (payload.guestId !== undefined) this.guests.add(payload.guestId);
    this.receivingGuest = payload.guestId;
    this.resyncRequested = decoded.length < payload.messages.length && payload.guestId !== undefined;
    try {
      this.peer.receive(decoded, payload.guestId);
    } finally {
      this.receivingGuest = undefined;
    }
    if (this.resyncRequested && payload.guestId !== undefined && this.ended === null && this.opened) {
      this.resyncRequested = false;
      this.flush();
      this.bridge.sendCollabDocMessages({ sessionId: this.sessionId, docId: this.docId, messages: [], resyncGuestId: payload.guestId });
    }
    // Yjs changes the document's client id if it ever sees its own id in a remote struct; every id the
    // host has used stays the host's.
    this.hostClients.add(this.peer.doc.clientID);
    // One relay per received batch, however many awareness messages it held (no amplification).
    const relay = this.awarenessRelay;
    this.awarenessRelay = null;
    if (relay && relay.ids.size > 0) this.queue(this.peer.awarenessMessages([...relay.ids]), relay.source);
    if (this.ended === null && this.peer.text.length > COLLAB_COEDIT_MAX_TEXT_CHARS) this.stop(COLLAB_COEDIT_TOO_LARGE);
  }

  /**
   * A guest may introduce new awareness client ids and update its own, never the host's or another
   * guest's. Beyond `MAX_AWARENESS_IDS_PER_GUEST` the guest's oldest id is removed.
   */
  private acceptAwareness(clientId: number, guestKey: string): boolean {
    if (clientId === this.peer.awareness.clientID || this.hostClients.has(clientId) || this.retiredEditClients.has(clientId)) return false;
    // Cursor and edit ids are one namespace: another guest's edit id is never a cursor here.
    const editOwner = this.editOwners.get(clientId);
    if (editOwner !== undefined && editOwner !== guestKey) return false;
    const owner = this.awarenessOwners.get(clientId);
    if (owner !== undefined) return owner === guestKey;
    const owned = [...this.awarenessOwners].filter(([, key]) => key === guestKey).map(([id]) => id);
    if (owned.length >= MAX_AWARENESS_IDS_PER_GUEST) this.dropAwareness(owned.slice(0, owned.length - MAX_AWARENESS_IDS_PER_GUEST + 1));
    this.awarenessOwners.set(clientId, guestKey);
    return true;
  }

  /**
   * A guest's edit may add content only under Yjs client ids it owns, or under a new id it then owns.
   * Structs the host already has are not new content (a guest's sync answer may repeat them). The
   * host's ids, retired ids and other guests' ids are never accepted for new content.
   */
  private acceptUpdate(structs: CoeditStructRange[], guestKey: string): boolean {
    this.hostClients.add(this.peer.doc.clientID);
    const claims = new Set<number>();
    for (const struct of structs) {
      if (Y.getState(this.peer.doc.store, struct.client) >= struct.clock + struct.length) continue;
      if (this.hostClients.has(struct.client) || this.retiredEditClients.has(struct.client)) return false;
      const owner = this.editOwners.get(struct.client);
      if (owner !== undefined && owner !== guestKey) return false;
      // Another guest's cursor id is its replica's edit id: it cannot be pre-claimed.
      const cursorOwner = this.awarenessOwners.get(struct.client);
      if (cursorOwner !== undefined && cursorOwner !== guestKey) return false;
      if (owner === undefined) claims.add(struct.client);
    }
    for (const client of claims) this.claimEditClient(client, guestKey);
    return true;
  }

  private claimEditClient(client: number, guestKey: string): void {
    const owned = [...this.editOwners].filter(([, key]) => key === guestKey).map(([id]) => id);
    for (const old of owned.slice(0, Math.max(0, owned.length - MAX_EDIT_CLIENTS_PER_GUEST + 1))) this.retireEditClient(old);
    this.editOwners.set(client, guestKey);
  }

  private retireEditClient(client: number): void {
    this.editOwners.delete(client);
    this.retiredEditClients.add(client);
    while (this.retiredEditClients.size > MAX_RETIRED_EDIT_CLIENTS) this.retiredEditClients.delete(this.retiredEditClients.values().next().value!);
  }

  /** Removes awareness states the host holds for these ids; the removal goes to every guest. */
  private dropAwareness(clientIds: number[]): void {
    for (const id of clientIds) this.awarenessOwners.delete(id);
    const present = clientIds.filter((id) => this.peer.awareness.getStates().has(id));
    if (present.length > 0 && this.ended === null) awarenessProtocol.removeAwarenessStates(this.peer.awareness, present, "host");
  }

  /**
   * A guest can never appear as the host or as someone else: its awareness user is set here from its
   * authenticated identity, and only a well-formed `cursor` is kept. The cleaned states then go to the
   * other guests.
   */
  private labelGuests(clientIds: number[], removed: number[], source: string | undefined): void {
    const states = this.peer.awareness.getStates();
    for (const clientId of clientIds) {
      const state = states.get(clientId) as Record<string, unknown> | undefined;
      if (!state) continue;
      const owner = this.awarenessOwners.get(clientId);
      const cursor = sanitizeCoeditCursor(state.cursor);
      const clean: Record<string, unknown> = {
        user: {
          name: `${this.guestName(owner ? owner : undefined)} (guest)`,
          color: GUEST_COEDIT_COLOR,
          colorLight: `${GUEST_COEDIT_COLOR}33`,
        },
        ...(cursor ? { cursor } : {}),
      };
      states.set(clientId, clean);
    }
    if (source === undefined) return;
    if (this.awarenessRelay?.source !== source) this.awarenessRelay = { source, ids: new Set() };
    for (const id of [...clientIds, ...removed]) this.awarenessRelay.ids.add(id);
  }

  /** A guest left or was removed: its awareness, waiting sync request and partial chunks go. */
  removeGuest(guestId: string): void {
    this.guests.delete(guestId);
    // Its edit client ids stay unclaimable, so nobody can continue writing under them.
    const owned = [...this.editOwners].filter(([, key]) => key === guestId).map(([client]) => client);
    for (const client of owned) this.retireEditClient(client);
    this.pendingVectors.delete(guestId);
    this.peer.forgetSource(guestId);
    this.dropAwareness([...this.awarenessOwners].filter(([, key]) => key === guestId).map(([id]) => id));
  }

  /** Keeps only the guests still connected (from Main's state). */
  retainGuests(guestIds: readonly string[]): void {
    const keep = new Set(guestIds);
    // Every guest the host heard from counts, including one that only sent pieces of a split message.
    const known = [...this.guests, ...this.awarenessOwners.values(), ...this.pendingVectors.keys(), ...this.editOwners.values()];
    const gone = new Set(known.filter((key) => key !== NO_GUEST && !keep.has(key)));
    for (const guestId of gone) this.removeGuest(guestId);
    for (const guestId of guestIds) this.guests.add(guestId);
  }

  private finish(reason: string): void {
    this.ended = reason;
    if (this.answerTimer !== null) clearTimeout(this.answerTimer);
    this.answerTimer = null;
    this.undoManager.destroy();
    this.peer.destroy();
    this.onEnded(reason);
  }

  /** Ends co-editing (host action, size limit); Main closes the document for the guest. */
  stop(reason: string = COLLAB_COEDIT_STOPPED): void {
    if (this.ended !== null) return;
    if (this.opened) this.flush();
    else this.outgoing = [];
    if (this.opened) this.bridge.closeCollabDoc({ sessionId: this.sessionId, docId: this.docId, reason });
    this.finish(reason);
  }

  /** Main already closed the document (sharing ended, the guest left, a refused message): end without telling it. */
  endedByMain(reason: string): void {
    if (this.ended !== null) return;
    this.finish(reason);
  }
}
