import { subscribeBashOutputProgress } from "./bash-progress-poller.js";
import { buildBashOutputPreview } from "./bash-output-preview.js";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rm, stat, statfs, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import { bashSanitizedReceiptPath, type BashSanitizedOutputReceipt } from "@orvlet/shared/bash-sanitized-output";
import { decodeExecutionOutputBuffer } from "./outputEncoding.js";
import type {
  ExecutionOutputMask,
  ExecutionOutputMaskStream,
  ExecutionStreamResult,
  ExecutionOutputPreview,
} from "@orvlet/contracts";

const OUTPUT_WATCH_INTERVAL_MS = 5_000;
const OUTPUT_FILE_MODE = 0o600;
const PROGRESS_TAIL_MAX_BYTES = 4096;

export interface BashFileOutputOptions {
  /** Present only for an approved Bash call that filled at least one secret value (row 3241). */
  mask?: ExecutionOutputMask;
  /** Random per-writer identity, also written to the retained receipt before the child starts. */
  sanitizationGeneration?: string;
  sessionId?: string;
  toolCallId?: string;
  /** Raw bytes are counted separately so expanding placeholders cannot evade the output limit. */
  rawOutputLimitBytes?: number;
  onRawOutputLimit?: () => void;
  onWriteError?: (error: Error) => void;
}

/** Bash only holds the file identity and the observer; the original output is written by the subprocess, not passed through the Node collector. */
export class BashFileOutput {
  private handle?: FileHandle;
  private created = false;
  private prepared = false;
  private watchTimer?: NodeJS.Timeout;
  private unsubscribeProgress?: () => void;
  private progressDelay?: NodeJS.Timeout;
  private stream?: ExecutionOutputMaskStream;
  private queue: Promise<void> = Promise.resolve();
  private rawBytes = 0;
  private limitNotified = false;
  private finished = false;
  private discarded = false;
  private writeError?: Error;
  private finishPromise?: Promise<void>;
  readonly sanitizationGeneration?: string;

  constructor(
    readonly path: string,
    private readonly platform: NodeJS.Platform,
    private readonly legacyEncoding: string | null,
    private readonly options: BashFileOutputOptions = {},
  ) {
    this.sanitizationGeneration = options.mask
      ? (options.sanitizationGeneration ?? randomBytes(16).toString("hex"))
      : undefined;
  }

  get fd(): number | undefined {
    return this.handle?.fd;
  }

  get sanitized(): boolean {
    return this.options.mask !== undefined;
  }

  /** The first failure that made masked output unavailable; never falls back to raw bytes. */
  get failure(): Error | undefined {
    return this.writeError;
  }

  get rawByteCount(): number {
    return this.rawBytes;
  }

  async prepare(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const existing = await lstat(this.path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    const flags =
      constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0);
    this.handle = await open(this.path, flags, OUTPUT_FILE_MODE);
    // A pre-created file may carry a wider mode; the owner still keeps it private.
    await this.handle.chmod(OUTPUT_FILE_MODE).catch(() => undefined);
    this.created = existing === undefined;
    this.prepared = true;
    if (this.options.mask) {
      this.stream = this.options.mask.createStream();
      await this.writeReceipt();
    }
  }

  private async writeReceipt(): Promise<void> {
    const generation = this.sanitizationGeneration;
    if (!generation) throw new Error("A sanitized Bash output needs a writer generation");
    const receipt: BashSanitizedOutputReceipt = {
      version: 1,
      outputFile: this.path,
      generation,
      sessionId: this.options.sessionId ?? "unknown-session",
      toolCallId: this.options.toolCallId ?? "unknown-tool-call",
      createdAt: new Date().toISOString(),
    };
    const receiptPath = bashSanitizedReceiptPath(this.path);
    const flags =
      constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0);
    const handle = await open(receiptPath, flags, OUTPUT_FILE_MODE);
    await handle.chmod(OUTPUT_FILE_MODE).catch(() => undefined);
    try {
      await handle.writeFile(`${JSON.stringify(receipt)}\n`, "utf8");
    } finally {
      await handle.close();
    }
  }

  /** Feeds one merged-output chunk through the call's streaming masker. */
  append(chunk: Uint8Array): Promise<void> {
    if (!this.stream || this.finished || this.discarded || this.writeError) {
      return this.queue;
    }
    this.rawBytes += chunk.byteLength;
    const limit = this.options.rawOutputLimitBytes;
    if (!this.limitNotified && limit !== undefined && limit > 0 && this.rawBytes > limit) {
      this.limitNotified = true;
      this.options.onRawOutputLimit?.();
    }
    this.queue = this.queue.then(async () => {
      if (this.writeError || this.discarded) return;
      try {
        const masked = this.stream!.write(chunk);
        await this.writeMasked(masked);
      } catch (error) {
        this.fail(error);
      }
    });
    return this.queue;
  }

  /** Waits for all chunks queued so far to be masked and appended. */
  async flush(): Promise<void> {
    await this.queue;
  }

  /** End-of-input: resolve the masker carry, flush it and close the output file. */
  finish(): Promise<void> {
    if (!this.sanitized || this.discarded) return Promise.resolve();
    this.finishPromise ??= (async () => {
      await this.queue;
      if (!this.writeError) {
        try {
          const tail = this.stream!.end();
          if (tail.byteLength > 0) await this.writeMasked(tail);
        } catch (error) {
          this.fail(error);
        }
      }
      this.finished = true;
      await this.closeHandle();
    })();
    return this.finishPromise;
  }

  private async writeMasked(bytes: Uint8Array): Promise<void> {
    if (bytes.byteLength === 0) return;
    const handle = this.handle;
    if (!handle) throw new Error("The sanitized Bash output was closed before it finished");
    let offset = 0;
    while (offset < bytes.byteLength) {
      const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset);
      if (bytesWritten <= 0) throw new Error("The sanitized Bash output write made no progress");
      offset += bytesWritten;
    }
  }

  private fail(error: unknown): void {
    if (this.writeError) return;
    this.writeError = error instanceof Error ? error : new Error(String(error));
    this.options.onWriteError?.(this.writeError);
  }

  private async closeHandle(): Promise<void> {
    const handle = this.handle;
    this.handle = undefined;
    // fd cleanup failure cannot mask cancellation or the result, nor can it prevent the adapter from releasing other lifecycle resources.
    await handle?.close().catch(() => undefined);
  }

  async close(): Promise<void> {
    // A sanitized writer owns its file until the merged pipe reaches EOF (a background command or
    // an inherited descriptor may outlive the root shell). The adapter's finally block must not
    // cut it off; finish() closes it, discard() closes it on failure.
    if (this.sanitized && !this.finished && !this.discarded) return;
    await this.closeHandle();
  }

  async discard(): Promise<void> {
    this.discarded = true;
    await this.closeHandle();
    if (this.created) {
      // Cleanup failure cannot mask cancellation or the real spawn result, nor can the original file be deleted.
      await rm(this.path, { force: true }).catch(() => undefined);
      if (this.sanitized) {
        await rm(bashSanitizedReceiptPath(this.path), { force: true }).catch(() => undefined);
      }
    }
    this.prepared = false;
  }

  watchLimit(maxBytes: number, onLimit: () => void): void {
    this.stopWatching();
    let checking = false;
    const timer = setInterval(() => {
      if (checking) return;
      checking = true;
      void stat(this.path)
        .then(
          (file) => {
            // stat can exit, or the background is returned only after transfer; the old observer cannot end the new state.
            if (this.watchTimer !== timer || file.size <= maxBytes) return;
            this.stopWatching();
            onLimit();
          },
          () => undefined,
        )
        .finally(() => {
          checking = false;
        });
    }, OUTPUT_WATCH_INTERVAL_MS);
    timer.unref();
    this.watchTimer = timer;
  }

  stopWatching(): void {
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.unsubscribeProgress?.();
    if (this.progressDelay) clearTimeout(this.progressDelay);
    this.watchTimer = undefined;
    this.unsubscribeProgress = undefined;
    this.progressDelay = undefined;
  }

  watchProgress(
    maxBytes: number,
    delayMs: number,
    intervalMs: number,
    onRead: (output: ExecutionStreamResult, preview: ExecutionOutputPreview) => void,
  ): void {
    this.unsubscribeProgress?.();
    this.unsubscribeProgress = undefined;
    if (this.progressDelay) clearTimeout(this.progressDelay);
    this.progressDelay = setTimeout(() => {
      this.progressDelay = undefined;
      let previousLines = 0;
      this.unsubscribeProgress = subscribeBashOutputProgress(intervalMs, async (isActive) => {
        const output = await readBashOutput(
          this.path,
          Math.min(maxBytes, PROGRESS_TAIL_MAX_BYTES),
          true,
          this.legacyEncoding,
        );
        // The shared interval is still serving other tasks; after cancellation/resubscription, this subscription must be left for later reading.
        if (!isActive()) return;
        const preview = buildBashOutputPreview(
          output.text,
          output.bytesRead,
          output.bytes,
          previousLines,
        );
        previousLines = preview.totalLines;
        onRead(output, preview);
      });
    }, delayMs);
    this.progressDelay.unref();
  }

  async result(maxBytes: number): Promise<ExecutionStreamResult> {
    if (!this.prepared) return { text: "", bytes: 0, truncated: false };
    try {
      const { bytesRead: _bytesRead, ...result } = await readBashOutput(
        this.path,
        maxBytes,
        false,
        this.legacyEncoding,
      );
      return this.sanitized
        ? {
            ...result,
            sanitized: true as const,
            ...(this.sanitizationGeneration
              ? { sanitizationGeneration: this.sanitizationGeneration }
              : {}),
          }
        : result;
    } catch (error) {
      const code = error instanceof Error && "code" in error ? String(error.code) : "unknown";
      return {
        text: `<bash output unavailable: output file ${this.path} could not be read (${code}).>`,
        bytes: 0,
        truncated: false,
      };
    }
  }
}

export async function readBashOutput(
  path: string,
  maxBytes: number,
  tail: boolean,
  legacyEncoding: string | null,
): Promise<ExecutionStreamResult & { bytesRead: number }> {
  const handle = await open(path, "r");
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, Math.max(0, maxBytes));
    const offset = tail ? size - length : 0;
    const buffer = Buffer.allocUnsafe(length);
    let bytesRead = 0;
    while (bytesRead < length) {
      const read = await handle.read(buffer, bytesRead, length - bytesRead, offset + bytesRead);
      if (read.bytesRead === 0) break;
      bytesRead += read.bytesRead;
    }
    return {
      text: decodeExecutionOutputBuffer(buffer.subarray(0, bytesRead), legacyEncoding),
      bytes: size,
      bytesRead,
      truncated: size > bytesRead,
      artifactPath: path,
      artifactBytes: size,
      artifactTruncated: false,
    };
  } finally {
    await handle.close();
  }
}

export async function diagnoseLostBashOutput(outputPath: string): Promise<string | undefined> {
  try {
    const outputDirectory = dirname(outputPath);
    const fileSystem = await statfs(outputDirectory, { bigint: true });
    const availableMegabytes = (fileSystem.bavail * fileSystem.bsize) / (1024n * 1024n);
    const recoveryHint = "Free up space on this filesystem.";
    if (availableMegabytes < 0n) return undefined;
    if (availableMegabytes < 10n) {
      return `Command output was lost: the temp filesystem at ${outputDirectory} is full (${availableMegabytes}MB free). The child process's stdout/stderr writes failed with ENOSPC. ${recoveryHint}`;
    }
    if (fileSystem.files > 0n && fileSystem.ffree < 1000n) {
      return `Command output was lost: the temp filesystem at ${outputDirectory} is out of inodes (${fileSystem.ffree} free). The child process's stdout/stderr writes failed with ENOSPC. ${recoveryHint}`;
    }
  } catch {

  }
  return undefined;
}
