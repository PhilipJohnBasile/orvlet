/**
 * Layer 1: Binary Serialization
 *
 * RPC messages need to be encoded in binary to be passed through IMessagePassingProtocol and transmitted.
 * This is done here via VS Code's custom serialization protocol:
 *
 * Format: [1-byte type tag] [VQL-encoded length] [data]
 *
 * VQL (Variable-Length Quantity) stores 7 bits of data per byte; the highest bit marks whether a following byte exists.
 * Small numbers need 1 byte; larger numbers grow as needed, more compact than a fixed 4 bytes.
 */

import { VSBuffer } from "./buffer.js";

// ============================================================================
// Reader / Writer Interface
// ============================================================================

export interface IReader {
  read(bytes: number): VSBuffer;
  /** Binary payload hook; ordinary reads always retain their existing copy semantics. */
  readBuffer?(bytes: number): VSBuffer;
}

export interface IWriter {
  write(buffer: VSBuffer): void;
}

/**
 * BufferReader: reads data sequentially from a VSBuffer.
 * Internally maintains a pos marker.
 */
export class BufferReader implements IReader {
  private pos = 0;

  constructor(
    private buffer: VSBuffer,
    private readonly options: { borrowBinaryPayloads?: boolean } = {},
  ) {}

  read(bytes: number): VSBuffer {
    this.validateRead(bytes);
    const result = this.buffer.slice(this.pos, this.pos + bytes);
    this.pos += result.byteLength;
    return result;
  }

  /**
   * Opt-in requires a complete message that its producer never mutates, detaches or reuses.
   * The returned range keeps its backing storage alive; consumers must not widen that range.
   */
  readBuffer(bytes: number): VSBuffer {
    this.validateRead(bytes);
    if (
      this.options.borrowBinaryPayloads &&
      bytes >= 64 * 1024 &&
      this.buffer.buffer.buffer instanceof ArrayBuffer &&
      this.buffer.buffer.buffer.byteLength <= 2 * bytes + 4096
    ) {
      const result = VSBuffer.wrap(this.buffer.buffer.subarray(this.pos, this.pos + bytes));
      this.pos += bytes;
      return result;
    }
    return this.read(bytes);
  }

  private validateRead(bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > this.buffer.byteLength - this.pos) {
      throw new RangeError("RPC read exceeds the available message bytes");
    }
  }
}

/**
 * BufferWriter: collects multiple written buffers and exposes them at once via the .buffer property.
 * Avoids frequent memory copies when writing.
 */
export class BufferWriter implements IWriter {
  private buffers: VSBuffer[] = [];

  get buffer(): VSBuffer {
    return VSBuffer.concat(this.buffers);
  }

  write(buffer: VSBuffer): void {
    this.buffers.push(buffer);
  }
}

// ============================================================================
// VQL coded
// ============================================================================

/**
 * Reads a VQL variable-length quantity.
 * @see https://en.wikipedia.org/wiki/Variable-length_quantity
 */
function readIntVQL(reader: IReader): number {
  let value = 0;
  for (let n = 0; ; n += 7) {
    const next = reader.read(1);
    if (next.byteLength !== 1 || (n === 28 && next.buffer[0] > 0x0f)) {
      throw new RangeError("Invalid RPC VQL integer");
    }
    value |= (next.buffer[0] & 0b01111111) << n;
    if (!(next.buffer[0] & 0b10000000)) {
      return value;
    }
  }
}

const vqlZero = createOneByteBuffer(0);

/**
 * Writes a VQL variable-length quantity.
 * Example: 0 → [0x00], 127 → [0x7F], 128 → [0x80, 0x01]
 */
function writeInt32VQL(writer: IWriter, value: number): void {
  if (value === 0) {
    writer.write(vqlZero);
    return;
  }
  let len = 0;
  for (let v = value; v !== 0; v = v >>> 7) {
    len++;
  }

  const scratch = VSBuffer.alloc(len);
  for (let i = 0; value !== 0; i++) {
    scratch.buffer[i] = value & 0b01111111;
    value = value >>> 7;
    if (value > 0) {
      scratch.buffer[i] |= 0b10000000;
    }
  }
  writer.write(scratch);
}

// ============================================================================
// Type of data labels
// ============================================================================

enum DataType {
  Undefined = 0,
  String = 1,
  Buffer = 2,
  VSBuffer = 3,
  Array = 4,
  Object = 5, // JSON fallback
  Int = 6, // VQL variable-length quantity
}

function createOneByteBuffer(value: number): VSBuffer {
  const result = VSBuffer.alloc(1);
  result.writeUInt8(value, 0);
  return result;
}

/** Pre-created labels buffer type; avoids allocating memory on every sequence. */
const BufferPresets = {
  Undefined: createOneByteBuffer(DataType.Undefined),
  String: createOneByteBuffer(DataType.String),
  Buffer: createOneByteBuffer(DataType.Buffer),
  VSBuffer: createOneByteBuffer(DataType.VSBuffer),
  Array: createOneByteBuffer(DataType.Array),
  Object: createOneByteBuffer(DataType.Object),
  Int: createOneByteBuffer(DataType.Int),
};

const RPC_NESTED_UINT8_ARRAY_MARKER = "__orvlet_rpc_nested_uint8array_v1";
const RPC_NESTED_UINT8_ARRAY_BASE64_KEY = "base64";

// ============================================================================
// serialize / deserialize
// ============================================================================

/**
 * Setting the arbitrary data to writer.
 *
 * The format:[1 byte Type of] [VQL The length(If necessary)] [The data]
 *
 * Every piece RPC message = serialize(header) + serialize(body)
 * header Usually is [RequestType, id, channelName, methodName]
 * body Method parameters or return values
 */
export function serialize(writer: IWriter, data: any): void {
  if (typeof data === "undefined") {
    writer.write(BufferPresets.Undefined);
  } else if (typeof data === "string") {
    const buffer = VSBuffer.fromString(data);
    writer.write(BufferPresets.String);
    writeInt32VQL(writer, buffer.byteLength);
    writer.write(buffer);
  } else if (data instanceof VSBuffer) {
    writer.write(BufferPresets.VSBuffer);
    writeInt32VQL(writer, data.byteLength);
    writer.write(data);
  } else if (data instanceof Uint8Array) {
    const buffer = VSBuffer.wrap(data);
    writer.write(BufferPresets.Buffer);
    writeInt32VQL(writer, buffer.byteLength);
    writer.write(buffer);
  } else if (Array.isArray(data)) {
    writer.write(BufferPresets.Array);
    writeInt32VQL(writer, data.length);
    for (const el of data) {
      serialize(writer, el);
    }
  } else if (typeof data === "number" && (data | 0) === data) {
    // The whole number VQL The code, more than JSON more compact
    writer.write(BufferPresets.Int);
    writeInt32VQL(writer, data);
  } else {
    // In the object field Uint8Array Before will be JSON.stringify Started to {"0":...},
    // The Distance RPC After receiving it is no longer a binary system skill sync Such archive transfers will fail in the decompression phase.
    // Keep here Object JSON fallback The form of the protocol, only for the embedded Uint8Array Add label and restore when anti-series.
    const buffer = VSBuffer.fromString(JSON.stringify(data, encodeRpcJsonValue));
    writer.write(BufferPresets.Object);
    writeInt32VQL(writer, buffer.byteLength);
    writer.write(buffer);
  }
}

/**
 * from reader Anti-Series Data
 */
export function deserialize(reader: IReader): any {
  const type = reader.read(1).readUInt8(0);

  switch (type) {
    case DataType.Undefined:
      return undefined;
    case DataType.String:
      return reader.read(readIntVQL(reader)).toString();
    case DataType.Buffer:
    case DataType.VSBuffer: {
      const length = readIntVQL(reader);
      const buffer = reader.readBuffer ? reader.readBuffer(length) : reader.read(length);
      if (length < 0 || buffer.byteLength !== length) {
        throw new RangeError("RPC binary payload exceeds the available message bytes");
      }
      return type === DataType.Buffer ? buffer.buffer : buffer;
    }
    case DataType.Array: {
      const length = readIntVQL(reader);
      const result: any[] = [];
      for (let i = 0; i < length; i++) {
        result.push(deserialize(reader));
      }
      return result;
    }
    case DataType.Object:
      return JSON.parse(reader.read(readIntVQL(reader)).toString(), decodeRpcJsonValue);
    case DataType.Int:
      return readIntVQL(reader);
  }
}

function encodeRpcJsonValue(this: Record<string, unknown>, key: string, value: unknown): unknown {
  // JSON.stringify calls toJSON() before the replacer. Node Buffer (a Uint8Array subclass)
  // defines Buffer.prototype.toJSON(), so `value` arrives already expanded into
  // { type: "Buffer", data: [...] } (~3.6x larger and no longer binary on decode).
  // Inspect the original property on the holder instead.
  const original = this[key];
  if (original instanceof Uint8Array) {
    return {
      [RPC_NESTED_UINT8_ARRAY_MARKER]: true,
      [RPC_NESTED_UINT8_ARRAY_BASE64_KEY]: bytesToBase64(original),
    };
  }
  return value;
}

function decodeRpcJsonValue(_key: string, value: unknown): unknown {
  if (!isRpcEncodedUint8Array(value)) {
    return value;
  }
  return base64ToBytes(value[RPC_NESTED_UINT8_ARRAY_BASE64_KEY]);
}

function isRpcEncodedUint8Array(value: unknown): value is {
  [RPC_NESTED_UINT8_ARRAY_MARKER]: true;
  [RPC_NESTED_UINT8_ARRAY_BASE64_KEY]: string;
} {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    record[RPC_NESTED_UINT8_ARRAY_MARKER] === true &&
    typeof record[RPC_NESTED_UINT8_ARRAY_BASE64_KEY] === "string" &&
    Object.keys(record).length === 2
  );
}

function bytesToBase64(bytes: Uint8Array): string {
  const bufferCtor = (
    globalThis as {
      Buffer?: {
        from(
          arrayBuffer: ArrayBufferLike,
          byteOffset: number,
          length: number,
        ): { toString(encoding: "base64"): string };
      };
    }
  ).Buffer;
  if (bufferCtor) {
    // Zero-copy view over only [byteOffset, byteOffset + byteLength) so sliced Uint8Array /
    // Buffer.subarray views never serialize neighboring bytes from their backing ArrayBuffer.
    return bufferCtor.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }

  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, offset + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return globalThis.btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  const bufferCtor = (
    globalThis as {
      Buffer?: {
        from(input: string, encoding: "base64"): Uint8Array;
      };
    }
  ).Buffer;
  if (bufferCtor) {
    return new Uint8Array(bufferCtor.from(base64, "base64"));
  }

  const binary = globalThis.atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}
