// One side of a co-edited file (specs/collab-coediting.md, "Messages", "Chunks" and "Only the shared
// text"): a Yjs replica, its awareness, and the y-protocols sync and awareness messages framed like
// y-websocket (varint type 0 = sync, 1 = awareness, 2 = chunk of a larger message). The host (sharing
// window) and the guest (browser) use this same class; the transport only carries the bytes. Remote
// updates are checked (only the `content` text, within the document cap) before they are applied
// with the peer's remote origin. A plain peer never sends them back; a hub peer (the host, with
// several guests) hands applied remote changes to `onRemoteUpdate` so its owner can relay them to the
// other guests (specs/collab-coediting-multi-guest-row1247.md). Every received message names its
// source, so chunks of different guests are assembled separately.
import * as Y from "yjs";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { COLLAB_COEDIT_MAX_STATE_BYTES } from "./collab-coedit-limits.js";

export const COEDIT_MESSAGE_SYNC = 0;
export const COEDIT_MESSAGE_AWARENESS = 1;
export const COEDIT_MESSAGE_CHUNK = 2;
export const COEDIT_TEXT_NAME = "content";
/** Pieces of a message longer than this are sent separately (below Main's 256 KiB per message). */
export const COEDIT_CHUNK_BYTES = 192 * 1024;
/** Sources assembling a chunked message at the same time (more than the guest limit). */
const MAX_ASSEMBLING_SOURCES = 8;
/** Awareness entries accepted in one awareness message. */
const MAX_AWARENESS_ENTRIES = 64;

export interface CoeditUser {
  name: string;
  color: string;
}

export type CoeditRejection = "type" | "size" | "invalid" | "client";

/** New or repeated content of one Yjs client in an update: clocks `clock` to `clock + length - 1`. */
export interface CoeditStructRange {
  client: number;
  clock: number;
  length: number;
}

export interface CoeditPeerOptions {
  doc?: Y.Doc;
  user: CoeditUser;
  /** Hands messages to the transport (in order). */
  send(messages: Uint8Array[]): void;
  /**
   * After remote awareness states were added, changed or removed (the host overwrites their user and
   * relays them). `source` is the sender passed to `receive`.
   */
  onRemoteAwareness?(clientIds: number[], removed: number[], source: string | undefined): void;
  /**
   * Whether an awareness entry for `clientId` from `source` may be applied. Without this option every
   * entry is applied. The host uses it to keep each guest to the client ids it introduced.
   */
  acceptAwareness?(clientId: number, source: string | undefined): boolean;
  /**
   * A remote update was applied: its framed sync messages, for a hub to relay to its other peers.
   * `relayable` is false when it may also carry structs that were waiting for another source.
   */
  onRemoteUpdate?(messages: Uint8Array[], source: string | undefined, relayable: boolean): void;
  /**
   * Whether a checked remote update from `source` may be applied, given the client and clock range of
   * each struct it carries. The host uses it to keep each Yjs client id to the guest that owns it.
   */
  acceptUpdate?(structs: CoeditStructRange[], source: string | undefined): boolean;
  /**
   * A sync step 1 arrived. Without this option the peer answers at once; with it the owner decides
   * when (`answerSyncStep1`), which is how the host limits full-state answers.
   */
  onSyncStep1?(stateVector: Uint8Array, source: string | undefined): void;
  /** A remote update was refused (another shared type, the document cap, or undecodable). */
  onRejected?(reason: CoeditRejection): void;
  /** The document cap in bytes (default 4 MiB). */
  maxStateBytes?: number;
}

/** True when every item of `update` belongs directly to the top-level `content` text and holds text. */
export function updateTouchesOnlyContent(update: Uint8Array): boolean {
  const { structs } = Y.decodeUpdate(update);
  for (const struct of structs) {
    if (!(struct instanceof Y.Item)) continue; // GC and Skip carry no content
    if (struct.parentSub !== null) return false;
    // In a decoded update a top-level parent is its name (a string); a nested parent is an ID.
    const parent = struct.parent as unknown;
    if (parent !== null && parent !== COEDIT_TEXT_NAME) return false;
    if (!(struct.content instanceof Y.ContentString) && !(struct.content instanceof Y.ContentDeleted)) return false;
  }
  return true;
}

/** The client and clock range of every struct in `update` (skips carry no content). */
export function updateStructRanges(update: Uint8Array): CoeditStructRange[] {
  const ranges: CoeditStructRange[] = [];
  for (const struct of Y.decodeUpdate(update).structs) {
    if (struct instanceof Y.Skip) continue;
    ranges.push({ client: struct.id.client, clock: struct.id.clock, length: struct.length });
  }
  return ranges;
}

export class CoeditPeer {
  readonly doc: Y.Doc;
  readonly text: Y.Text;
  readonly awareness: awarenessProtocol.Awareness;
  /** The transaction origin of everything that came from the other side. */
  readonly remoteOrigin = { remote: true };
  private readonly send: (messages: Uint8Array[]) => void;
  private readonly options: CoeditPeerOptions;
  private readonly maxStateBytes: number;
  /** An upper bound of the encoded document size (recomputed exactly when it passes the cap). */
  private stateBytes = 0;
  private destroyed = false;
  private chunkCounter = 0;
  /** Chunked messages being assembled, one per source. */
  private readonly assembling = new Map<string, { id: number; count: number; parts: Uint8Array[]; bytes: number }>();
  /** The source of the messages `receive` is applying now. */
  private receivingFrom: string | undefined = undefined;
  /** Whether the document had structs waiting for missing history before the current remote update. */
  private hadPendingBefore = false;

  private readonly onUpdate = (update: Uint8Array, origin: unknown) => {
    this.stateBytes += update.length;
    const relay = origin === this.remoteOrigin ? this.options.onRemoteUpdate : undefined;
    if (this.destroyed || (origin === this.remoteOrigin && !relay)) return;
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, COEDIT_MESSAGE_SYNC);
    syncProtocol.writeUpdate(encoder, update);
    if (relay) relay(this.frame([encoding.toUint8Array(encoder)]), this.receivingFrom, !this.hadPendingBefore);
    else this.sendFramed([encoding.toUint8Array(encoder)]);
  };

  /** Local awareness changes (and renewals) go to the other side. */
  private readonly onAwareness = (change: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
    if (this.destroyed || origin === this.remoteOrigin) return;
    this.sendFramed([this.encodeAwareness([...change.added, ...change.updated, ...change.removed])]);
  };

  /**
   * Remote awareness states, before any view draws them: registered first on "change", so the host
   * can relabel a guest before the editor shows its cursor.
   */
  private readonly onAwarenessChange = (change: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
    if (this.destroyed || origin !== this.remoteOrigin) return;
    const present = [...change.added, ...change.updated].filter((id) => id !== this.awareness.clientID);
    const removed = change.removed.filter((id) => id !== this.awareness.clientID);
    if (present.length > 0 || removed.length > 0) this.options.onRemoteAwareness?.(present, removed, this.receivingFrom);
  };

  constructor(options: CoeditPeerOptions) {
    this.options = options;
    this.doc = options.doc ?? new Y.Doc();
    this.text = this.doc.getText(COEDIT_TEXT_NAME);
    this.awareness = new awarenessProtocol.Awareness(this.doc);
    this.send = options.send;
    this.maxStateBytes = options.maxStateBytes ?? COLLAB_COEDIT_MAX_STATE_BYTES;
    this.stateBytes = Y.encodeStateAsUpdate(this.doc).length;
    this.awareness.setLocalStateField("user", options.user);
    this.doc.on("update", this.onUpdate);
    this.awareness.on("change", this.onAwarenessChange);
    this.awareness.on("update", this.onAwareness);
  }

  /** The encoded size of the whole document now. */
  encodedStateBytes(): number {
    this.stateBytes = Y.encodeStateAsUpdate(this.doc).length;
    return this.stateBytes;
  }

  private encodeAwareness(clientIds: number[]): Uint8Array {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, COEDIT_MESSAGE_AWARENESS);
    encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(this.awareness, clientIds));
    return encoding.toUint8Array(encoder);
  }

  /** The framed awareness message of these client ids as this peer holds them (removed ones as null). */
  awarenessMessages(clientIds: number[]): Uint8Array[] {
    return clientIds.length > 0 ? this.frame([this.encodeAwareness(clientIds)]) : [];
  }

  /**
   * Applies an awareness update, keeping only the entries `acceptAwareness` allows. The entry format is
   * y-protocols' (count, then client id, clock and JSON state per entry).
   */
  private applyAwareness(update: Uint8Array): void {
    const accept = this.options.acceptAwareness;
    if (!accept) {
      awarenessProtocol.applyAwarenessUpdate(this.awareness, update, this.remoteOrigin);
      return;
    }
    const decoder = decoding.createDecoder(update);
    const count = decoding.readVarUint(decoder);
    if (count > MAX_AWARENESS_ENTRIES) throw new Error("too many awareness entries");
    const kept: { clientId: number; clock: number; state: string }[] = [];
    for (let index = 0; index < count; index += 1) {
      const clientId = decoding.readVarUint(decoder);
      const clock = decoding.readVarUint(decoder);
      const state = decoding.readVarString(decoder);
      if (clientId !== this.awareness.clientID && accept(clientId, this.receivingFrom)) kept.push({ clientId, clock, state });
    }
    if (kept.length === 0) return;
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, kept.length);
    for (const entry of kept) {
      encoding.writeVarUint(encoder, entry.clientId);
      encoding.writeVarUint(encoder, entry.clock);
      encoding.writeVarString(encoder, entry.state);
    }
    awarenessProtocol.applyAwarenessUpdate(this.awareness, encoding.toUint8Array(encoder), this.remoteOrigin);
  }

  /** How many sources have a split message partly assembled (bounded; for checks and tests). */
  get assemblingSources(): number {
    return this.assembling.size;
  }

  /** Forgets a source's partly assembled chunked message (it left). */
  forgetSource(source: string): void {
    this.assembling.delete(source);
  }

  /** Sends messages, cutting any longer than one chunk into type 2 pieces. */
  private sendFramed(messages: Uint8Array[]): void {
    const out = this.frame(messages);
    if (out.length > 0) this.send(out);
  }

  /** Cuts any message longer than one chunk into type 2 pieces. */
  private frame(messages: Uint8Array[]): Uint8Array[] {
    const out: Uint8Array[] = [];
    for (const message of messages) {
      if (message.length <= COEDIT_CHUNK_BYTES) {
        out.push(message);
        continue;
      }
      const id = (this.chunkCounter += 1);
      const count = Math.ceil(message.length / COEDIT_CHUNK_BYTES);
      for (let index = 0; index < count; index += 1) {
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, COEDIT_MESSAGE_CHUNK);
        encoding.writeVarUint(encoder, id);
        encoding.writeVarUint(encoder, index);
        encoding.writeVarUint(encoder, count);
        encoding.writeVarUint8Array(encoder, message.subarray(index * COEDIT_CHUNK_BYTES, (index + 1) * COEDIT_CHUNK_BYTES));
        out.push(encoding.toUint8Array(encoder));
      }
    }
    return out;
  }

  /** Opens the exchange: sync step 1 (what this side has) and this side's awareness. */
  start(): void {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, COEDIT_MESSAGE_SYNC);
    syncProtocol.writeSyncStep1(encoder, this.doc);
    this.sendFramed([encoding.toUint8Array(encoder), this.encodeAwareness([this.awareness.clientID])]);
  }

  /** Answers a sync step 1 with what that side lacks. Returns the bytes sent. */
  answerSyncStep1(stateVector: Uint8Array): number {
    if (this.destroyed) return 0;
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, COEDIT_MESSAGE_SYNC);
    syncProtocol.writeSyncStep2(encoder, this.doc, stateVector);
    const message = encoding.toUint8Array(encoder);
    this.sendFramed([message]);
    return message.length;
  }

  /** Checks and applies one remote update; false when refused. */
  private applyRemoteUpdate(update: Uint8Array): boolean {
    // The running estimate only grows; the exact size is computed when the estimate passes the cap.
    const tooLarge =
      update.length > this.maxStateBytes ||
      (this.stateBytes + update.length > this.maxStateBytes && this.encodedStateBytes() + update.length > this.maxStateBytes);
    if (tooLarge) {
      this.options.onRejected?.("size");
      return false;
    }
    if (!updateTouchesOnlyContent(update)) {
      this.options.onRejected?.("type");
      return false;
    }
    if (this.options.acceptUpdate && !this.options.acceptUpdate(updateStructRanges(update), this.receivingFrom)) {
      this.options.onRejected?.("client");
      return false;
    }
    this.hadPendingBefore = this.doc.store.pendingStructs !== null || this.doc.store.pendingDs !== null;
    Y.applyUpdate(this.doc, update, this.remoteOrigin);
    if (this.stateBytes > this.maxStateBytes && this.encodedStateBytes() > this.maxStateBytes) {
      this.options.onRejected?.("size");
      return false;
    }
    return true;
  }

  /** A type 2 piece from `source`; returns the whole message once its last piece arrived, else null. */
  private takeChunk(decoder: decoding.Decoder, source: string): Uint8Array | null {
    const id = decoding.readVarUint(decoder);
    const index = decoding.readVarUint(decoder);
    const count = decoding.readVarUint(decoder);
    const bytes = decoding.readVarUint8Array(decoder);
    const maxPieces = Math.ceil((this.maxStateBytes * 2) / COEDIT_CHUNK_BYTES) + 1;
    if (count < 2 || count > maxPieces || index >= count) throw new Error("bad chunk");
    if (index === 0) {
      this.assembling.delete(source);
      this.assembling.set(source, { id, count, parts: [], bytes: 0 });
      while (this.assembling.size > MAX_ASSEMBLING_SOURCES) this.assembling.delete(this.assembling.keys().next().value!);
    }
    const current = this.assembling.get(source);
    if (!current || current.id !== id || current.count !== count || current.parts.length !== index) {
      this.assembling.delete(source);
      throw new Error("chunk out of order");
    }
    current.parts.push(bytes);
    current.bytes += bytes.length;
    if (current.bytes > this.maxStateBytes * 2) {
      this.assembling.delete(source);
      throw new Error("chunks too large");
    }
    if (current.parts.length < count) return null;
    this.assembling.delete(source);
    const whole = new Uint8Array(current.bytes);
    let at = 0;
    for (const part of current.parts) {
      whole.set(part, at);
      at += part.length;
    }
    return whole;
  }

  /**
   * Applies messages from another peer (`source` names it on a hub) and answers what needs an answer.
   * Returns how many were refused.
   */
  receive(messages: Uint8Array[], source?: string): number {
    if (this.destroyed) return 0;
    this.receivingFrom = source;
    try {
      return this.receiveFrom(messages, source ?? "");
    } finally {
      this.receivingFrom = undefined;
      this.hadPendingBefore = false;
    }
  }

  private receiveFrom(messages: Uint8Array[], source: string): number {
    let refused = 0;
    const queue = [...messages];
    while (queue.length > 0) {
      const message = queue.shift()!;
      try {
        const decoder = decoding.createDecoder(message);
        const type = decoding.readVarUint(decoder);
        if (type === COEDIT_MESSAGE_CHUNK) {
          const whole = this.takeChunk(decoder, source);
          if (whole) {
            if (decoding.readVarUint(decoding.createDecoder(whole)) === COEDIT_MESSAGE_CHUNK) throw new Error("nested chunk");
            queue.unshift(whole);
          }
        } else if (type === COEDIT_MESSAGE_SYNC) {
          const kind = decoding.readVarUint(decoder);
          if (kind === syncProtocol.messageYjsSyncStep1) {
            const stateVector = decoding.readVarUint8Array(decoder);
            if (this.options.onSyncStep1) this.options.onSyncStep1(stateVector, this.receivingFrom);
            else this.answerSyncStep1(stateVector);
          } else if (kind === syncProtocol.messageYjsSyncStep2 || kind === syncProtocol.messageYjsUpdate) {
            if (!this.applyRemoteUpdate(decoding.readVarUint8Array(decoder))) refused += 1;
          } else {
            throw new Error("unknown sync message");
          }
        } else if (type === COEDIT_MESSAGE_AWARENESS) {
          this.applyAwareness(decoding.readVarUint8Array(decoder));
        } else {
          throw new Error("unknown message");
        }
      } catch {
        refused += 1;
        this.options.onRejected?.("invalid");
      }
    }
    return refused;
  }

  /** Tells the other side this peer left (awareness removed) and stops listening. */
  destroy(): void {
    if (this.destroyed) return;
    awarenessProtocol.removeAwarenessStates(this.awareness, [this.awareness.clientID], "local");
    this.destroyed = true;
    this.doc.off("update", this.onUpdate);
    this.awareness.off("update", this.onAwareness);
    this.awareness.off("change", this.onAwarenessChange);
    this.awareness.destroy();
  }
}

/** Base64 of bytes (works in Node and browsers). */
export function coeditToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

export function coeditFromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let at = 0; at < binary.length; at += 1) bytes[at] = binary.charCodeAt(at);
  return bytes;
}

/** The smallest single replacement turning `before` into `after` (common prefix and suffix kept). */
export function coeditTextChange(before: string, after: string): { from: number; remove: number; insert: string } | null {
  if (before === after) return null;
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
  let end = 0;
  while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end += 1;
  return { from: start, remove: before.length - start - end, insert: after.slice(start, after.length - end) };
}

export { awarenessProtocol, Y };
