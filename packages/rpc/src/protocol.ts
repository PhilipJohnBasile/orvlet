/**
 * Layer 2: Abstract Transmission Protocol
 *
 * IMessagePassingProtocol is the backbone of the entire IPC framework—
 * It sits above the Channel RPC layer (fully transport-agnostic),
 * It sits below concrete transports (Electron/MessagePort/Socket/ChildProcess).
 *
 * Just implement send() and onMessage to access the whole RPC framework.
 */

import { VSBuffer } from "./buffer.js";
import { Event, Emitter, IDisposable, DisposableStore } from "./foundation.js";

// ============================================================================
// The core transmission interface
// ============================================================================

/**
 * IMessagePassingProtocol — the core abstraction of the entire framework
 *
 * This is VS Code's secret to communication capability: upper-layer code only sees send/onMessage,
 * regardless of what lies underneath—Electron IPC, MessagePort, WebSocket or TCP socket.
 */
export interface IMessagePassingProtocol {
  send(buffer: VSBuffer): void;
  readonly onMessage: Event<VSBuffer>;
  readonly onClose?: Event<void>;
  drain?(): Promise<void>;
}

/**
 * Connection-level read-only flow-control observations.
 *
 * transport maintains unacknowledged bytes and state boundaries; the business layer can only subscribe and cannot forge ACK or change the water level.
 */
export interface ConnectionFlowControl {
  readonly unacknowledgedBytes: number;
  readonly onSaturated: Event<void>;
  readonly onDrained: Event<void>;
}

export type MessagePortFlowState = "saturated" | "drained";

export interface MessagePortFlowControl {
  __orvletRpcControl: "connection-flow-v1";
  state: MessagePortFlowState;
}

export type MessagePortPayload = Uint8Array | MessagePortFlowControl;

function isMessagePortFlowControl(value: unknown): value is MessagePortFlowControl {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    record.__orvletRpcControl === "connection-flow-v1" &&
    (record.state === "saturated" || record.state === "drained") &&
    Object.keys(record).length === 2
  );
}

// ============================================================================
// Socket interface (for TCP/WebSocket stream transport)
// ============================================================================

/**
 * ISocket abstracts the underlying network socket.
 * In Node.js, this is net.Socket; in the browser, it is WebSocket.
 */
export interface ISocket extends IDisposable {
  onData: Event<VSBuffer>;
  onClose: Event<void>;
  onEnd: Event<void>;
  write(buffer: VSBuffer): void;
  end(): void;
  drain(): Promise<void>;
}

// ============================================================================
// ChunkStream — handles TCP fragments and packets
// ============================================================================

/**
 * TCP is a stream: a single write does not guarantee it will be fully received by one read.
 * ChunkStream buffers the received fragments and reads as many bytes as required.
 */
export class ChunkStream {
  private chunks: VSBuffer[] = [];
  private totalLength = 0;

  get byteLength(): number {
    return this.totalLength;
  }

  acceptChunk(chunk: VSBuffer): void {
    this.chunks.push(chunk);
    this.totalLength += chunk.byteLength;
  }

  /**
   * Peeks at byteCount bytes without consuming the underlying pump.
   *
   * Socket/stdio transmission may naturally be fragmented.
   * Under the previous protocol, when reading the body, the header was read first and then the body was read again,
   * which would lose the corresponding header and cause the message to be peeked forever. Call a check first
   * to confirm "the whole packet has been read", and only consume after that.
   */
  peek(byteCount: number): VSBuffer | null {
    if (this.totalLength < byteCount) {
      return null;
    }

    if (this.chunks[0].byteLength >= byteCount) {
      return this.chunks[0].slice(0, byteCount);
    }

    const result = VSBuffer.alloc(byteCount);
    let offset = 0;
    for (const chunk of this.chunks) {
      if (offset >= byteCount) {
        break;
      }

      const remaining = byteCount - offset;
      const copyLength = Math.min(chunk.byteLength, remaining);
      result.set(copyLength === chunk.byteLength ? chunk : chunk.slice(0, copyLength), offset);
      offset += copyLength;
    }

    return result;
  }

  /** Before the throw byteCount byth */
  skip(byteCount: number): void {
    const discarded = this.read(byteCount);
    if (!discarded) {
      throw new Error(`ChunkStream.skip(${byteCount}) Beyond the readable range`);
    }
  }

  /** to read byteCount Not enough to return null */
  read(byteCount: number): VSBuffer | null {
    if (this.totalLength < byteCount) {
      return null;
    }

    if (this.chunks[0].byteLength === byteCount) {
      const result = this.chunks.shift()!;
      this.totalLength -= byteCount;
      return result;
    }

    if (this.chunks[0].byteLength > byteCount) {
      const result = this.chunks[0].slice(0, byteCount);
      this.chunks[0] = this.chunks[0].slice(byteCount);
      this.totalLength -= byteCount;
      return result;
    }

    // Need to cross several chunk to join
    const result = VSBuffer.alloc(byteCount);
    let offset = 0;
    while (offset < byteCount) {
      const chunk = this.chunks[0];
      const needed = byteCount - offset;
      if (chunk.byteLength <= needed) {
        result.set(chunk, offset);
        offset += chunk.byteLength;
        this.chunks.shift();
      } else {
        result.set(chunk.slice(0, needed), offset);
        this.chunks[0] = chunk.slice(needed);
        offset += needed;
      }
    }
    this.totalLength -= byteCount;
    return result;
  }
}

// ============================================================================
// Protocol — in ISocket the realization IMessagePassingProtocol
// ============================================================================

/**
 * News in the form (13 bytes header):
 *
 * ┌─────────┬──────────┬──────────┬──────────────┐
 * │ type(1) │  id(4)   │  ack(4)  │  length(4)   │
 * └─────────┴──────────┴──────────┴──────────────┘
 *
 * type:   Type of information ( Regular, Ack, KeepAlive and then)
 * id:     Number of news
 * ack:    Confirm the number ( tell each other)"I have received your message ack Number of")
 * length: payload The length
 */
export enum ProtocolMessageType {
  None = 0,
  Regular = 1,
  Control = 2,
  Ack = 3,
  Disconnect = 5,
  ReplayRequest = 6,
  Pause = 7,
  Resume = 8,
  KeepAlive = 9,
}

export const HEADER_SIZE = 13; // 1 + 4 + 4 + 4

export class ProtocolMessage {
  constructor(
    public readonly type: ProtocolMessageType,
    public readonly id: number,
    public readonly ack: number,
    public readonly data: VSBuffer,
  ) {}

  get byteLength(): number {
    return HEADER_SIZE + this.data.byteLength;
  }
}

export function writeProtocolMessage(msg: ProtocolMessage): VSBuffer {
  const result = VSBuffer.alloc(HEADER_SIZE + msg.data.byteLength);
  result.writeUInt8(msg.type, 0);
  result.writeUInt32BE(msg.id, 1);
  result.writeUInt32BE(msg.ack, 5);
  result.writeUInt32BE(msg.data.byteLength, 9);
  result.set(msg.data, HEADER_SIZE);
  return result;
}

/**
 * The basis Protocol: in ISocket Updated news, implemented IMessagePassingProtocol.
 * Just make news, not do ACK/Re-connecting it is PersistentProtocol of the thing).
 */
export class SocketProtocol implements IMessagePassingProtocol {
  private readonly _onMessage = new Emitter<VSBuffer>();
  readonly onMessage = this._onMessage.event;
  private readonly _onClose = new Emitter<void>();
  readonly onClose = this._onClose.event;

  private readonly chunkStream = new ChunkStream();
  private readonly disposables = new DisposableStore();
  private closed = false;

  constructor(private socket: ISocket) {
    const handleClose = () => {
      if (this.closed) {
        return;
      }
      this.closed = true;
      this.disposables.dispose();
      this._onClose.fire();
    };
    this.disposables.add(
      socket.onData((data) => {
        if (this.closed) {
          return;
        }
        this.chunkStream.acceptChunk(data);
        this.readMessages();
      }),
    );
    this.disposables.add(socket.onClose(handleClose));
    this.disposables.add(socket.onEnd(handleClose));
  }

  send(buffer: VSBuffer): void {
    if (this.closed) {
      return;
    }
    this.writeMessage(new ProtocolMessage(ProtocolMessageType.Regular, 0, 0, buffer));
  }

  private writeMessage(msg: ProtocolMessage): void {
    this.socket.write(writeProtocolMessage(msg));
  }

  private readMessages(): void {
    while (true) {
      const header = this.chunkStream.peek(HEADER_SIZE);
      if (!header) {
        break;
      }

      const type = header.readUInt8(0) as ProtocolMessageType;
      const _id = header.readUInt32BE(1);
      const _ack = header.readUInt32BE(5);
      const length = header.readUInt32BE(9);

      const totalFrameLength = HEADER_SIZE + length;
      if (this.chunkStream.byteLength < totalFrameLength) {
        // cannot be body Not consumed in advance header, Otherwise, the following data is collected
        // Not yet to find the length of the message, the caller will always wait for one that will never be completed Promise.
        break;
      }

      this.chunkStream.skip(HEADER_SIZE);

      if (length === 0) {
        if (type === ProtocolMessageType.Regular) {
          this._onMessage.fire(VSBuffer.alloc(0));
        }
        continue;
      }

      const body = this.chunkStream.read(length);
      if (!body) {
        throw new Error("SocketProtocol After reading the full length body should not be empty");
      }

      if (type === ProtocolMessageType.Regular) {
        this._onMessage.fire(body);
      }
    }
  }

  async drain(): Promise<void> {
    return this.socket.drain();
  }

  dispose(): void {
    this.closed = true;
    this.disposables.dispose();
    this._onMessage.dispose();
    this._onClose.dispose();
  }
}

// ============================================================================
// QueueProtocol — protocol pairs in memory, used for testing
// ============================================================================

/**
 * Create a pair connected through a memory bar protocol,
 * One end send The news will appear at the other end onMessage.
 * It is very suitable for unit testing, without the need for real network connection.
 */
export function createQueuePair(): [IMessagePassingProtocol, IMessagePassingProtocol] {
  const emitterA = new Emitter<VSBuffer>();
  const emitterB = new Emitter<VSBuffer>();

  const protocolA: IMessagePassingProtocol = {
    send: (buffer: VSBuffer) => {
      // A Messages sent → B received
      setTimeout(() => emitterB.fire(buffer), 0);
    },
    onMessage: emitterA.event,
  };

  const protocolB: IMessagePassingProtocol = {
    send: (buffer: VSBuffer) => {
      // B Messages sent → A received
      setTimeout(() => emitterA.fire(buffer), 0);
    },
    onMessage: emitterB.event,
  };

  return [protocolA, protocolB];
}

// ============================================================================
// MessagePort protocol — used Web Worker / Electron sandbox
// ============================================================================

/**
 * MessagePort The smallest statement of the interface,
 * Make this Protocol It can be used simultaneously in the browser and Electron In the use.
 */
export interface MessagePortLike {
  addEventListener(type: "message", listener: (e: { data: MessagePortPayload }) => void): void;
  removeEventListener(type: "message", listener: (e: { data: MessagePortPayload }) => void): void;
  postMessage(message: MessagePortPayload): void;
  start(): void;
  close(): void;
}

/**
 * in MessagePort The realization IMessagePassingProtocol.
 * This is the simplest transmission — there is no need to be separated, because MessagePort the news itself is the boundary.
 */
export class MessagePortProtocol implements IMessagePassingProtocol {
  private readonly _onMessage = new Emitter<VSBuffer>();
  readonly onMessage = this._onMessage.event;
  private readonly _onFlowState = new Emitter<MessagePortFlowState>();
  readonly onFlowState = this._onFlowState.event;

  private readonly handler: (e: { data: MessagePortPayload }) => void;

  constructor(private port: MessagePortLike) {
    this.handler = (e: { data: MessagePortPayload }) => {
      // Object.keys on a typed array would allocate one property name per byte.
      if (e.data instanceof Uint8Array) {
        this._onMessage.fire(VSBuffer.wrap(e.data));
      } else if (isMessagePortFlowControl(e.data)) {
        this._onFlowState.fire(e.data.state);
      }
    };
    this.port.addEventListener("message", this.handler);
    this.port.start();
  }

  send(buffer: VSBuffer): void {
    this.port.postMessage(buffer.buffer);
  }

  sendFlowState(state: MessagePortFlowState): void {
    this.port.postMessage({ __orvletRpcControl: "connection-flow-v1", state });
  }

  disconnect(): void {
    this.port.removeEventListener("message", this.handler);
    this.port.close();
    this._onMessage.dispose();
    this._onFlowState.dispose();
  }
}
