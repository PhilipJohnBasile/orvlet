import { appendFileSync, mkdirSync } from "node:fs";
import { appendFile, mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Appends Main's log lines to their daily file off the main thread (specs/standalone-desktop.md,
 * "Main log"). Lines are queued in order and written by one asynchronous drain that batches
 * consecutive lines for the same file into one append. The log directory is created once per daily
 * file instead of once per line, and again (with one immediate retry) if an append finds it
 * missing. `flushSync` writes whatever is still queued synchronously; Main calls it only when the
 * process exits or crashes.
 *
 * A failed write drops that batch silently (logging must never break the app), exactly like the
 * synchronous writer it replaces.
 */
export interface LogFileWriterOptions {
  /** Called before each append with the target file; may throw to simulate a write fault. */
  beforeAppend?: (filePath: string) => void;
  /** A daily file that reaches this size is rotated to `<file>.1`; default 10 MiB (specs/standalone-desktop.md, "Main log"). */
  maxFileBytes?: number;
  /** How many rotated files (`.1` newest to `.N` oldest) are kept per daily file; default 3. */
  keepRotated?: number;
}

export const DEFAULT_LOG_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_LOG_KEEP_ROTATED = 3;

/** Shifts `<file>.1..N-1` up by one, drops `.N` and moves the full file to `.1`. */
export async function rotateLogFile(filePath: string, keep: number): Promise<void> {
  await rm(`${filePath}.${keep}`, { force: true });
  for (let index = keep - 1; index >= 1; index -= 1) {
    await rename(`${filePath}.${index}`, `${filePath}.${index + 1}`).catch(() => undefined);
  }
  await rename(filePath, `${filePath}.1`);
}

interface PendingLine {
  filePath: string;
  line: string;
}

export class LogFileWriter {
  private readonly pending: PendingLine[] = [];
  /** Daily files whose directory was created by this writer. */
  private readonly ensuredFiles = new Set<string>();
  private drainPromise: Promise<void> | null = null;
  /** The batch the drain has taken but not yet handed to `appendFile`; `flushSync` writes it so an exit loses nothing. */
  private inFlight: { batch: { filePath: string; text: string }; appending: boolean } | null = null;

  constructor(private readonly options: LogFileWriterOptions = {}) {}

  /** Queues one complete line (including its trailing newline) for `filePath`. */
  append(filePath: string, line: string): void {
    this.pending.push({ filePath, line });
    this.drainPromise ??= this.drain();
  }

  /** Resolves once every line queued so far is on disk (or dropped after a write failure). */
  async flush(): Promise<void> {
    while (this.drainPromise) await this.drainPromise;
  }

  /** Writes every queued line synchronously. Only for process exit or a crash. */
  flushSync(): void {
    // A batch the drain took but has not started appending (it is waiting on mkdir or rotation) is written here, in order,
    // and the drain then skips it. One whose append already started is left to finish.
    const flight = this.inFlight;
    const queued: Array<{ filePath: string; text: string }> = [];
    if (flight && !flight.appending) {
      queued.push(flight.batch);
      this.inFlight = null;
    }
    while (queued.length > 0 || this.pending.length > 0) {
      const batch = queued.shift() ?? this.takeBatch();
      try {
        if (!this.ensuredFiles.has(batch.filePath)) {
          mkdirSync(dirname(batch.filePath), { recursive: true });
          this.markEnsured(batch.filePath);
        }
        this.options.beforeAppend?.(batch.filePath);
        try {
          appendFileSync(batch.filePath, batch.text);
        } catch (error) {
          if (!isMissingDirectory(error)) throw error;
          mkdirSync(dirname(batch.filePath), { recursive: true });
          appendFileSync(batch.filePath, batch.text);
        }
      } catch {
        // Log writing failure should not affect the operation of the application.
      }
    }
  }

  private markEnsured(filePath: string): void {
    // One entry per daily file; old days are forgotten.
    if (this.ensuredFiles.size >= 8) this.ensuredFiles.clear();
    this.ensuredFiles.add(filePath);
  }

  private takeBatch(): { filePath: string; text: string } {
    const first = this.pending.shift() as PendingLine;
    let text = first.line;
    while (this.pending[0]?.filePath === first.filePath) {
      text += (this.pending.shift() as PendingLine).line;
    }
    return { filePath: first.filePath, text };
  }

  private async rotateIfFull(filePath: string, incomingBytes: number): Promise<void> {
    const max = this.options.maxFileBytes ?? DEFAULT_LOG_MAX_FILE_BYTES;
    const info = await stat(filePath).catch(() => null);
    if (!info || info.size === 0 || info.size + incomingBytes <= max) return;
    // A failed rotation keeps appending to the same file: logging must never break the app.
    await rotateLogFile(filePath, Math.max(1, this.options.keepRotated ?? DEFAULT_LOG_KEEP_ROTATED)).catch(() => undefined);
  }

  private async drain(): Promise<void> {
    try {
      while (this.pending.length > 0) {
        const batch = this.takeBatch();
        const flight = { batch, appending: false };
        this.inFlight = flight;
        try {
          if (!this.ensuredFiles.has(batch.filePath)) {
            await mkdir(dirname(batch.filePath), { recursive: true });
            this.markEnsured(batch.filePath);
          }
          this.options.beforeAppend?.(batch.filePath);
          await this.rotateIfFull(batch.filePath, batch.text.length);
          // `flushSync` already wrote this batch while the drain waited.
          if (this.inFlight !== flight) continue;
          flight.appending = true;
          try {
            await appendFile(batch.filePath, batch.text);
          } catch (error) {
            // The log directory was removed while the app runs: create it again once.
            if (!isMissingDirectory(error)) throw error;
            await mkdir(dirname(batch.filePath), { recursive: true });
            await appendFile(batch.filePath, batch.text);
          }
        } catch {
          // Log writing failure should not affect the operation of the application.
        } finally {
          if (this.inFlight === flight) this.inFlight = null;
        }
      }
    } finally {
      this.drainPromise = null;
    }
  }
}

function isMissingDirectory(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}
