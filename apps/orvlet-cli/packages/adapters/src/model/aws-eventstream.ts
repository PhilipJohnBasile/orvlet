// AWS event-stream binary framing (application/vnd.amazon.eventstream), used by Bedrock's
// ConverseStream and InvokeModelWithResponseStream (specs/cloud-provider-credentials.md).
//
// Message: total length (u32) | headers length (u32) | prelude CRC-32 | headers | payload | message CRC-32

export type AwsEventStreamHeaderValue = string | number | boolean | bigint | Uint8Array | Date;

export interface AwsEventStreamMessage {
  readonly headers: Readonly<Record<string, AwsEventStreamHeaderValue>>;
  readonly payload: Uint8Array;
}

export class AwsEventStreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AwsEventStreamError";
  }
}

const PRELUDE_LENGTH = 12;
const MIN_MESSAGE_LENGTH = 16;
/** Far above any Bedrock event; bounds memory if a stream is corrupt. */
const MAX_MESSAGE_LENGTH = 16 * 1024 * 1024;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function decodeHeaders(bytes: Uint8Array): Record<string, AwsEventStreamHeaderValue> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  const headers: Record<string, AwsEventStreamHeaderValue> = {};
  let offset = 0;
  const need = (count: number) => {
    if (offset + count > bytes.length) throw new AwsEventStreamError("The event stream has a truncated header.");
  };
  while (offset < bytes.length) {
    need(1);
    const nameLength = view.getUint8(offset);
    offset += 1;
    need(nameLength + 1);
    const name = decoder.decode(bytes.subarray(offset, offset + nameLength));
    offset += nameLength;
    const type = view.getUint8(offset);
    offset += 1;
    let value: AwsEventStreamHeaderValue;
    switch (type) {
      case 0:
        value = true;
        break;
      case 1:
        value = false;
        break;
      case 2:
        need(1);
        value = view.getInt8(offset);
        offset += 1;
        break;
      case 3:
        need(2);
        value = view.getInt16(offset);
        offset += 2;
        break;
      case 4:
        need(4);
        value = view.getInt32(offset);
        offset += 4;
        break;
      case 5:
        need(8);
        value = view.getBigInt64(offset);
        offset += 8;
        break;
      case 6:
      case 7: {
        need(2);
        const length = view.getUint16(offset);
        offset += 2;
        need(length);
        const raw = bytes.subarray(offset, offset + length);
        value = type === 7 ? decoder.decode(raw) : raw.slice();
        offset += length;
        break;
      }
      case 8:
        need(8);
        value = new Date(Number(view.getBigInt64(offset)));
        offset += 8;
        break;
      case 9:
        need(16);
        value = bytes.slice(offset, offset + 16);
        offset += 16;
        break;
      default:
        throw new AwsEventStreamError(`The event stream has an unknown header type ${type}.`);
    }
    headers[name] = value;
  }
  return headers;
}

/** Incremental decoder: push response body chunks, receive whole messages. */
export class AwsEventStreamDecoder {
  private buffer = new Uint8Array(0);

  push(chunk: Uint8Array): AwsEventStreamMessage[] {
    const merged = new Uint8Array(this.buffer.length + chunk.length);
    merged.set(this.buffer);
    merged.set(chunk, this.buffer.length);
    this.buffer = merged;
    const messages: AwsEventStreamMessage[] = [];
    for (;;) {
      if (this.buffer.length < PRELUDE_LENGTH) break;
      const view = new DataView(this.buffer.buffer, this.buffer.byteOffset, this.buffer.byteLength);
      const totalLength = view.getUint32(0);
      const headersLength = view.getUint32(4);
      if (crc32(this.buffer.subarray(0, 8)) !== view.getUint32(8)) {
        throw new AwsEventStreamError("The event stream prelude checksum does not match.");
      }
      if (
        totalLength < MIN_MESSAGE_LENGTH ||
        totalLength > MAX_MESSAGE_LENGTH ||
        headersLength > totalLength - MIN_MESSAGE_LENGTH
      ) {
        throw new AwsEventStreamError("The event stream has an invalid message length.");
      }
      if (this.buffer.length < totalLength) break;
      const message = this.buffer.subarray(0, totalLength);
      const messageView = new DataView(message.buffer, message.byteOffset, message.byteLength);
      if (crc32(message.subarray(0, totalLength - 4)) !== messageView.getUint32(totalLength - 4)) {
        throw new AwsEventStreamError("The event stream message checksum does not match.");
      }
      const headers = decodeHeaders(message.subarray(PRELUDE_LENGTH, PRELUDE_LENGTH + headersLength));
      const payload = message.slice(PRELUDE_LENGTH + headersLength, totalLength - 4);
      messages.push({ headers, payload });
      this.buffer = this.buffer.slice(totalLength);
    }
    return messages;
  }

  /** Whether bytes of an unfinished message remain (a truncated stream). */
  hasPartialMessage(): boolean {
    return this.buffer.length > 0;
  }
}

/** Encodes one message with string headers; used by fake servers in tests. */
export function encodeAwsEventStreamMessage(
  headers: Readonly<Record<string, string>>,
  payload: Uint8Array | string,
): Uint8Array {
  const encoder = new TextEncoder();
  const body = typeof payload === "string" ? encoder.encode(payload) : payload;
  const headerParts: Uint8Array[] = [];
  for (const [name, value] of Object.entries(headers)) {
    const nameBytes = encoder.encode(name);
    const valueBytes = encoder.encode(value);
    const part = new Uint8Array(1 + nameBytes.length + 1 + 2 + valueBytes.length);
    const view = new DataView(part.buffer);
    part[0] = nameBytes.length;
    part.set(nameBytes, 1);
    part[1 + nameBytes.length] = 7;
    view.setUint16(2 + nameBytes.length, valueBytes.length);
    part.set(valueBytes, 4 + nameBytes.length);
    headerParts.push(part);
  }
  const headersLength = headerParts.reduce((sum, part) => sum + part.length, 0);
  const totalLength = PRELUDE_LENGTH + headersLength + body.length + 4;
  const message = new Uint8Array(totalLength);
  const view = new DataView(message.buffer);
  view.setUint32(0, totalLength);
  view.setUint32(4, headersLength);
  view.setUint32(8, crc32(message.subarray(0, 8)));
  let offset = PRELUDE_LENGTH;
  for (const part of headerParts) {
    message.set(part, offset);
    offset += part.length;
  }
  message.set(body, offset);
  view.setUint32(totalLength - 4, crc32(message.subarray(0, totalLength - 4)));
  return message;
}
