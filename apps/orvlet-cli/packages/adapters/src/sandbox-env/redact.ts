// Streaming redaction of an environment's secret values from command output
// (specs/portable-sandbox-environments.md). A command never receives a secret, but a service may
// echo the header the broker added; the echoed value is replaced before it reaches the caller.
// Matches split across chunks are caught by holding back the last (longest pattern - 1) bytes.
import { Transform, type TransformCallback } from "node:stream";

interface Pattern {
  value: Buffer;
  replacement: Buffer;
}

/** The secret as written plus its base64 and URL-encoded forms. */
export function secretPatterns(secrets: ReadonlyMap<string, string>): Pattern[] {
  const patterns: Pattern[] = [];
  for (const [name, secret] of secrets) {
    const replacement = Buffer.from(`[redacted:${name}]`);
    const forms = new Set([secret, Buffer.from(secret).toString("base64"), encodeURIComponent(secret)]);
    for (const form of forms) if (form.length > 0) patterns.push({ value: Buffer.from(form), replacement });
  }
  return patterns.sort((a, b) => b.value.length - a.value.length);
}

function replaceAll(input: Buffer, patterns: readonly Pattern[]): Buffer {
  let output = input;
  for (const pattern of patterns) {
    let index = output.indexOf(pattern.value);
    if (index < 0) continue;
    const parts: Buffer[] = [];
    let start = 0;
    while (index >= 0) {
      parts.push(output.subarray(start, index), pattern.replacement);
      start = index + pattern.value.length;
      index = output.indexOf(pattern.value, start);
    }
    parts.push(output.subarray(start));
    output = Buffer.concat(parts);
  }
  return output;
}

export class SecretRedactor extends Transform {
  private pending: Buffer = Buffer.alloc(0);

  private readonly holdBack: number;

  private emitted = 0;

  /** Bytes dropped after `maxBytes`. */
  dropped = 0;

  constructor(
    private readonly patterns: readonly Pattern[],
    private readonly maxBytes: number,
  ) {
    super();
    this.holdBack = Math.max(0, ...patterns.map((pattern) => pattern.value.length - 1));
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    const combined = replaceAll(Buffer.concat([this.pending, chunk]), this.patterns);
    const cut = Math.max(0, combined.length - this.holdBack);
    this.pending = combined.subarray(cut);
    this.emit_(combined.subarray(0, cut));
    callback();
  }

  override _flush(callback: TransformCallback): void {
    this.emit_(replaceAll(this.pending, this.patterns));
    this.pending = Buffer.alloc(0);
    callback();
  }

  private emit_(data: Buffer): void {
    if (data.length === 0) return;
    const room = Math.max(0, this.maxBytes - this.emitted);
    if (room > 0) this.push(data.subarray(0, room));
    this.emitted += Math.min(room, data.length);
    this.dropped += Math.max(0, data.length - room);
  }
}

/** Redacts a whole string (journal arguments). */
export function redactText(text: string, patterns: readonly Pattern[]): string {
  return replaceAll(Buffer.from(text), patterns).toString();
}
