// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3198 targets 5,000 scrollback lines and 8 MiB of rendered text. xterm limits
// lines itself, but not bytes, so the budget measures the text xterm really holds through its
// public buffer API (UTF-8 bytes, not JavaScript characters or PTY escape sequences) and lowers
// the scrollback option after coalesced parse barriers. Queued/instantaneous bytes and heap are
// not bounded by this measurement. Pure planning helpers are exported for tests.
export const TERMINAL_SCROLLBACK_MAX_LINES = 5000;
export const TERMINAL_SCROLLBACK_MAX_BYTES = 8 * 1024 * 1024;

const encoder = new TextEncoder();
const MAX_ENFORCE_PASSES = 4;
const MEASUREMENT_INPUT_BYTES = 1024 * 1024;
const IDLE_MEASUREMENT_MS = 32;
const TRIM_TARGET_BYTES = TERMINAL_SCROLLBACK_MAX_BYTES - MEASUREMENT_INPUT_BYTES;

export interface ScrollbackBufferLine {
  translateToString(trimRight?: boolean): string;
}

/** The public xterm buffer shape the budget measures; `Terminal.buffer.normal` has it. */
export interface ScrollbackBuffer {
  readonly length: number;
  getLine(index: number): ScrollbackBufferLine | undefined;
}

export interface ScrollbackTerminal {
  options: { scrollback?: number };
  readonly rows: number;
  buffer: {
    readonly normal: ScrollbackBuffer;
    readonly alternate: ScrollbackBuffer;
  };
  onWriteParsed?(listener: () => void): { dispose(): void };
  onResize?(listener: (size: { cols: number; rows: number }) => void): { dispose(): void };
  /** Used as a barrier: the callback runs after every earlier queued write has been parsed. */
  write?(data: string, callback?: () => void): void;
}

export interface ScrollbackBudgetState {
  /** UTF-8 bytes of the text xterm holds after the measurement (both buffers). */
  bytes: number;
  /** False when the measured buffers still exceed the budget after enforcement. */
  fits: boolean;
}

export interface ScrollbackLimitPlan {
  /** The `options.scrollback` value to apply (never above the current value). */
  scrollback: number;
  /** Total buffer lines the applied limit expects to keep, viewport rows included. */
  lines: number;
  /** Bytes of the newest lines that fit the plan. */
  bytes: number;
  /** False when even the visible rows cannot fit under the byte limit. */
  fits: boolean;
}

export interface ScrollbackLimitInput {
  lineBytes: readonly number[];
  alternateBytes?: number;
  rows: number;
  currentScrollback?: number;
  maxLines?: number;
  maxBytes?: number;
}

/** UTF-8 bytes xterm stores for one buffer line, including its line separator. */
export function terminalLineBytes(line: ScrollbackBufferLine): number {
  return encoder.encode(line.translateToString(true)).length + 1;
}

export function terminalBufferLineBytes(buffer: ScrollbackBuffer): number[] {
  const bytes: number[] = [];
  for (let index = 0; index < buffer.length; index += 1) {
    const line = buffer.getLine(index);
    bytes.push(line ? terminalLineBytes(line) : 1);
  }
  return bytes;
}

export function terminalBufferBytes(buffer: ScrollbackBuffer): number {
  return terminalBufferLineBytes(buffer).reduce((total, bytes) => total + bytes, 0);
}

/**
 * Chooses the next scrollback line limit. The limit is never raised in the same terminal session:
 * raising it after a wide-line trim would let the next write trim again on every chunk.
 */
export function planScrollbackLimit(input: ScrollbackLimitInput): ScrollbackLimitPlan {
  const maxLines = input.maxLines ?? TERMINAL_SCROLLBACK_MAX_LINES;
  const maxBytes = input.maxBytes ?? TERMINAL_SCROLLBACK_MAX_BYTES;
  const rows = Math.max(0, input.rows);
  const current = Math.max(0, Math.min(input.currentScrollback ?? maxLines, maxLines));
  const capacity = maxBytes - (input.alternateBytes ?? 0);
  const maxTotal = maxLines + rows;
  const lineBytes = input.lineBytes;

  let total = 0;
  for (const bytes of lineBytes) total += bytes;
  if (total <= capacity && lineBytes.length <= maxTotal) {
    return { scrollback: current, lines: lineBytes.length, bytes: total, fits: true };
  }

  // Keep the newest lines that fit. The visible rows stay even when they alone are too wide;
  // that case is reported as not fitting rather than silently dropping the user's screen.
  const minimumTotal = Math.min(rows, lineBytes.length);
  let kept = 0;
  let keptBytes = 0;
  const scanLimit = Math.min(lineBytes.length, maxTotal);
  for (let index = lineBytes.length - 1; index >= 0 && kept < scanLimit; index -= 1) {
    const bytes = lineBytes[index] ?? 0;
    if (keptBytes + bytes > capacity) break;
    keptBytes += bytes;
    kept += 1;
  }

  if (kept < minimumTotal) {
    let viewportBytes = 0;
    for (let index = lineBytes.length - minimumTotal; index < lineBytes.length; index += 1) {
      viewportBytes += lineBytes[index] ?? 0;
    }
    return { scrollback: 0, lines: minimumTotal, bytes: viewportBytes, fits: false };
  }

  let scrollback = Math.max(0, Math.min(maxLines, current, kept - rows));
  // Reflow can grow the text without a new write. If the current limit is already the computed
  // one, drop one more line so the next measurement makes progress instead of looping unchanged.
  if (scrollback === current && total > capacity && scrollback > 0) {
    scrollback -= 1;
  }
  return {
    scrollback,
    lines: Math.min(lineBytes.length, scrollback + rows),
    bytes: keptBytes,
    fits: true,
  };
}

/** Counts output and trims the terminal's scrollback when xterm's real buffer passes the limits. */
export class ScrollbackBudget {
  private bytes = 0;
  private fits = true;
  private barrierScheduled = false;
  private disposed = false;
  private version = 0;
  private inputBytes = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private lastScrollback: number;
  private readonly subscriptions: Array<{ dispose(): void }> = [];

  constructor(
    private readonly term: ScrollbackTerminal,
    private onLimit?: (lines: number, state: ScrollbackBudgetState) => void,
  ) {
    this.lastScrollback = term.options.scrollback ?? TERMINAL_SCROLLBACK_MAX_LINES;
    const writeSubscription = term.onWriteParsed?.(() => { if (this.inputBytes > 0) this.scheduleIdleMeasurement(); });
    if (writeSubscription) this.subscriptions.push(writeSubscription);
    const resizeSubscription = term.onResize?.(() => { this.version += 1; this.scheduleEnforce(); });
    if (resizeSubscription) this.subscriptions.push(resizeSubscription);
  }

  /** Records admission after term.write, as in the PTY production path. Never reset on partial parse. */
  note(text: string): void {
    if (this.disposed || !text) return;
    this.version += 1;
    this.inputBytes += encoder.encode(text).length;
    this.scheduleIdleMeasurement();
    if (this.inputBytes >= MEASUREMENT_INPUT_BYTES) this.scheduleEnforce();
  }

  dispose(): void {
    this.disposed = true;
    this.onLimit = undefined;
    clearTimeout(this.idleTimer);
    for (const subscription of this.subscriptions) subscription.dispose();
    this.subscriptions.length = 0;
  }

  /** A single mount projects owner state; an old cleanup cannot clear a newer binding. */
  bindProjection(listener: (lines: number, state: ScrollbackBudgetState) => void): { dispose(): void } {
    this.onLimit = listener;
    this.reapply();
    return { dispose: () => { if (this.onLimit === listener) this.onLimit = undefined; } };
  }

  /** Re-sends the current limit to a new container when a persistent terminal is reused. */
  reapply(): void {
    this.publish(
      this.term.options.scrollback ?? TERMINAL_SCROLLBACK_MAX_LINES,
      { bytes: this.bytes, fits: this.fits },
      true,
    );
  }

  private scheduleIdleMeasurement(): void {
    if (this.disposed) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.scheduleEnforce(), IDLE_MEASUREMENT_MS);
  }

  /** A parse barrier retires only its captured input watermark, preserving later queued work. */
  private scheduleEnforce(): void {
    if (this.disposed || this.barrierScheduled) return;
    this.barrierScheduled = true;
    // Defer admission so synchronous bursts share one barrier, rather than one per chunk.
    queueMicrotask(() => {
      if (this.disposed) return;
      const version = this.version;
      const admittedBytes = this.inputBytes;
      const finish = () => {
        this.barrierScheduled = false;
        if (this.disposed) return;
        this.inputBytes -= admittedBytes;
        clearTimeout(this.idleTimer);
        this.enforce();
        if (version !== this.version) {
          this.scheduleIdleMeasurement();
          if (this.inputBytes >= MEASUREMENT_INPUT_BYTES) this.scheduleEnforce();
        }
      };
      if (this.term.write) this.term.write("", finish);
      else finish();
    });
  }

  private enforce(): void {
    for (let pass = 0; pass < MAX_ENFORCE_PASSES; pass += 1) {
      const normal = this.term.buffer.normal;
      const alternateBytes = terminalBufferBytes(this.term.buffer.alternate);
      const lineBytes = terminalBufferLineBytes(normal);
      const total = lineBytes.reduce((sum, bytes) => sum + bytes, 0) + alternateBytes;
      const current = this.term.options.scrollback ?? TERMINAL_SCROLLBACK_MAX_LINES;

      if (total <= TERMINAL_SCROLLBACK_MAX_BYTES && normal.length <= TERMINAL_SCROLLBACK_MAX_LINES + this.term.rows) {
        this.bytes = total;
        this.publish(current, { bytes: total, fits: true });
        return;
      }

      const plan = planScrollbackLimit({
        lineBytes,
        alternateBytes,
        rows: this.term.rows,
        currentScrollback: current,
        maxBytes: TRIM_TARGET_BYTES,
      });
      if (plan.scrollback < current) {
        this.term.options.scrollback = plan.scrollback;
        continue;
      }

      // The visible rows alone (or a grid the option cannot shrink below) exceed the limit.
      this.bytes = total;
      this.publish(current, { bytes: total, fits: total <= TERMINAL_SCROLLBACK_MAX_BYTES });
      return;
    }

    // Reflow can need more than one trim; report the measured result honestly.
    const total =
      terminalBufferBytes(this.term.buffer.normal) + terminalBufferBytes(this.term.buffer.alternate);
    this.bytes = total;
    this.publish(this.term.options.scrollback ?? TERMINAL_SCROLLBACK_MAX_LINES, {
      bytes: total,
      fits: total <= TERMINAL_SCROLLBACK_MAX_BYTES,
    });
  }

  private publish(lines: number, state: ScrollbackBudgetState, force = false): void {
    if (!force && lines === this.lastScrollback && state.fits === this.fits) return;
    this.lastScrollback = lines;
    this.fits = state.fits;
    this.onLimit?.(lines, state);
  }
}
