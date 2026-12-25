import { constants as zlibConstants, createInflate, type Inflate } from "node:zlib";
import { RfbError } from "./rfbError.js";

/**
 * One zlib stream per connection, as the Zlib encoding requires. Output is counted as it is
 * produced: past the rectangle's expected size the stream is destroyed at once, so a small
 * payload cannot inflate without bound (a zlib bomb).
 */
export class ZlibStream {
  private readonly inflate: Inflate = createInflate();
  private output: Buffer[] = [];
  private produced = 0;
  private limit = 0;
  private failure: Error | null = null;
  private pending: { reject: (error: Error) => void } | null = null;
  /** Largest number of inflated bytes held at once (tests). */
  peakBytes = 0;

  /** Inflated bytes seen for the current rectangle, kept or not (tests). */
  get inflatedBytes(): number {
    return this.produced;
  }

  constructor() {
    this.inflate.on("data", (chunk: Buffer) => {
      if (this.failure) return;
      this.produced += chunk.length;
      if (this.produced > this.limit) {
        this.fail(new RfbError("protocol_error", `A Zlib rectangle inflated past its expected ${this.limit} bytes.`));
        return;
      }
      this.output.push(chunk);
      this.peakBytes = Math.max(this.peakBytes, this.produced);
    });
    this.inflate.on("error", (error) => this.fail(error));
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    this.output = [];
    this.inflate.destroy();
    this.pending?.reject(error);
    this.pending = null;
  }

  async decompress(data: Buffer, expected: number): Promise<Buffer> {
    if (this.failure) throw this.failure;
    this.output = [];
    this.produced = 0;
    this.limit = expected;
    await new Promise<void>((resolve, reject) => {
      this.pending = { reject };
      this.inflate.write(data, (error) => {
        if (error) this.fail(error);
      });
      this.inflate.flush(zlibConstants.Z_SYNC_FLUSH, () => {
        this.pending = null;
        if (this.failure) reject(this.failure);
        else resolve();
      });
    });
    const out = Buffer.concat(this.output);
    this.output = [];
    if (out.length !== expected) {
      throw new RfbError("protocol_error", `A Zlib rectangle inflated to ${out.length} bytes, expected ${expected}.`);
    }
    return out;
  }

  close(): void {
    if (!this.inflate.destroyed) this.inflate.close();
  }
}
