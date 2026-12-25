// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// 2 ms server-side PTY output coalescer (specs/terminal-runtime-upgrades.md): batches bursty PTY
// chunks into smooth frames with a fixed 2 ms deadline and 64 KiB backpressure cap while preserving
// exact byte/character ordering, UTF-8 multi-byte sequences, and UTF-16 surrogate pairs.
import type { Osc7577ResumePayload } from "@orvlet/shared/cli-and-ops/terminal-osc7577-and-notices";
import {
  createOsc7577StreamInterceptor,
  type Osc7577MalformedReason,
  type Osc7577StreamInterceptor,
} from "./osc7577StreamInterceptor.js";

export const PTY_COALESCE_FLUSH_DELAY_MS = 2;
export const PTY_COALESCE_MAX_BUFFERED_BYTES = 64 * 1024;

export interface PtyOutputCoalescerOptions {
  /** Called synchronously whenever a coalesced frame is ready to emit. */
  readonly onFlush: (data: string) => void;
  /** Optional `OSC 7577` program-resume callback (#3401); when set, valid/rejected OSC 7577 frames are intercepted and stripped from visible output. */
  readonly onOsc7577Resume?: (payload: Osc7577ResumePayload) => void;
  /** Optional diagnostic callback invoked when an `OSC 7577` sequence is malformed, secret-bearing, oversized, or unterminated. */
  readonly onOsc7577Malformed?: (reason: Osc7577MalformedReason) => void;
  /** Maximum time (ms) a buffered chunk waits before flushing. Defaults to 2 ms. */
  readonly flushDelayMs?: number;
  /** UTF-8 byte cap at which buffered output flushes immediately. Defaults to 64 KiB. */
  readonly maxBufferedBytes?: number;
  /** Injectable timer factory for deterministic testing. */
  readonly setTimer?: (callback: () => void, delayMs: number) => unknown;
  /** Injectable timer cancellation for deterministic testing. */
  readonly clearTimer?: (handle: unknown) => void;
}

export interface PtyOutputCoalescer {
  /** Enqueues a decoded string chunk from the PTY. */
  push(data: string): void;
  /** Enqueues raw UTF-8 bytes safely across multi-byte character boundaries. */
  pushBytes(bytes: Uint8Array): void;
  /** Flushes buffered output immediately (retains any incomplete multi-byte UTF-8 tail until EOF). */
  flushNow(): void;
  /** Flushes all remaining output (including any incomplete UTF-8 tail) and permanently stops timers. */
  dispose(): void;
  /** Current UTF-8 byte count buffered and waiting to flush. */
  readonly bufferedBytes: number;
  /** True after `dispose()` has been called. */
  readonly disposed: boolean;
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function defaultSetTimer(callback: () => void, delayMs: number): ReturnType<typeof setTimeout> {
  const handle = setTimeout(callback, delayMs);
  handle.unref?.();
  return handle;
}

function defaultClearTimer(handle: unknown): void {
  clearTimeout(handle as ReturnType<typeof setTimeout>);
}

/**
 * Creates a bounded, fixed-window PTY output coalescer.
 *
 * - First chunk starts a single `flushDelayMs` timer (never reset by follow-up chunks, preventing
 *   latency starvation during continuous output).
 * - Crossing `maxBufferedBytes` cancels the timer and flushes immediately.
 * - `dispose()` synchronously flushes remaining output (including any streaming decoder tail) so
 *   PTY exit/EOF never loses tail bytes or leaks timers.
 */
export function createPtyOutputCoalescer(options: PtyOutputCoalescerOptions): PtyOutputCoalescer {
  const flushDelayMs = Math.max(0, options.flushDelayMs ?? PTY_COALESCE_FLUSH_DELAY_MS);
  const maxBufferedBytes = Math.max(1, options.maxBufferedBytes ?? PTY_COALESCE_MAX_BUFFERED_BYTES);
  const setTimer = options.setTimer ?? defaultSetTimer;
  const clearTimer = options.clearTimer ?? defaultClearTimer;
  const osc7577Interceptor: Osc7577StreamInterceptor | null =
    options.onOsc7577Resume || options.onOsc7577Malformed
      ? createOsc7577StreamInterceptor({
          ...(options.onOsc7577Resume ? { onResume: options.onOsc7577Resume } : {}),
          ...(options.onOsc7577Malformed ? { onMalformed: options.onOsc7577Malformed } : {}),
        })
      : null;

  let chunks: string[] = [];
  let queuedBytes = 0;
  let pendingHighSurrogate = "";
  let decoder: TextDecoder | null = null;
  let timerHandle: unknown = null;
  let hasTimer = false;
  let isDisposed = false;

  const cancelTimer = (): void => {
    if (!hasTimer) return;
    const handle = timerHandle;
    timerHandle = null;
    hasTimer = false;
    clearTimer(handle);
  };

  const emitBuffered = (includeTrailingSurrogate: boolean): void => {
    cancelTimer();
    if (includeTrailingSurrogate && pendingHighSurrogate.length > 0) {
      chunks.push(pendingHighSurrogate);
      pendingHighSurrogate = "";
    }
    if (chunks.length === 0) {
      queuedBytes = 0;
      return;
    }
    const payload = chunks.length === 1 ? chunks[0]! : chunks.join("");
    chunks = [];
    queuedBytes = 0;
    options.onFlush(payload);
  };

  const scheduleFlush = (): void => {
    if (hasTimer || isDisposed) return;
    hasTimer = true;
    timerHandle = setTimer(() => {
      timerHandle = null;
      hasTimer = false;
      emitBuffered(true);
    }, flushDelayMs);
  };

  const enqueueText = (raw: string): void => {
    if (isDisposed || raw.length === 0) return;

    let text = pendingHighSurrogate.length > 0 ? `${pendingHighSurrogate}${raw}` : raw;
    pendingHighSurrogate = "";

    if (isHighSurrogate(text.charCodeAt(text.length - 1))) {
      pendingHighSurrogate = text.slice(-1);
      text = text.slice(0, -1);
    }

    if (osc7577Interceptor && text.length > 0) {
      text = osc7577Interceptor.push(text);
    }

    if (text.length > 0) {
      chunks.push(text);
      queuedBytes += Buffer.byteLength(text, "utf8");
    }

    if (queuedBytes >= maxBufferedBytes) {
      // Flush complete text immediately while keeping a split trailing high surrogate held for the
      // next chunk; if no follow-up arrives within the window, the timer releases it cleanly.
      emitBuffered(false);
      if (pendingHighSurrogate.length > 0) {
        scheduleFlush();
      }
      return;
    }

    if (queuedBytes > 0 || pendingHighSurrogate.length > 0) {
      scheduleFlush();
    }
  };

  return {
    push(data: string): void {
      enqueueText(data);
    },

    pushBytes(bytes: Uint8Array): void {
      if (isDisposed || bytes.byteLength === 0) return;
      decoder ??= new TextDecoder("utf-8", { ignoreBOM: true });
      const decoded = decoder.decode(bytes, { stream: true });
      if (decoded.length > 0) {
        enqueueText(decoded);
      }
    },

    flushNow(): void {
      if (isDisposed) return;
      emitBuffered(true);
    },

    dispose(): void {
      if (isDisposed) return;
      if (decoder) {
        const tail = decoder.decode();
        decoder = null;
        if (tail.length > 0) {
          let combined = pendingHighSurrogate.length > 0 ? `${pendingHighSurrogate}${tail}` : tail;
          pendingHighSurrogate = "";
          if (osc7577Interceptor) {
            combined = osc7577Interceptor.push(combined);
          }
          if (combined.length > 0) {
            chunks.push(combined);
          }
        }
      }
      if (osc7577Interceptor) {
        if (pendingHighSurrogate.length > 0) {
          const filtered = osc7577Interceptor.push(pendingHighSurrogate);
          pendingHighSurrogate = "";
          if (filtered.length > 0) {
            chunks.push(filtered);
          }
        }
        const oscTail = osc7577Interceptor.flush();
        if (oscTail.length > 0) {
          chunks.push(oscTail);
        }
      }
      emitBuffered(true);
      isDisposed = true;
    },

    get bufferedBytes(): number {
      return queuedBytes + (pendingHighSurrogate.length > 0 ? Buffer.byteLength(pendingHighSurrogate, "utf8") : 0);
    },

    get disposed(): boolean {
      return isDisposed;
    },
  };
}
