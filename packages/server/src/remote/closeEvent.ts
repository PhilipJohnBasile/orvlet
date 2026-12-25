import { constants } from "node:os";
import { Emitter, type Event } from "@orvlet/rpc";

interface CloseEventController {
  event: Event<number>;
  fire(code: number): void;
}

export function createCloseEventController(): CloseEventController {
  const emitter = new Emitter<number>();
  let closed = false;
  let closeCode = 0;

  const event: Event<number> = (listener) => {
    // Remote commands may exit before the caller subscribes to onClose.
    // Replay the final close code to late subscribers so waitForClose never hangs.
    if (closed) {
      queueMicrotask(() => {
        listener(closeCode);
      });
      return { dispose() {} };
    }

    return emitter.event(listener);
  };

  const fire = (code: number) => {
    if (closed) {
      return;
    }
    closed = true;
    closeCode = code;
    emitter.fire(code);
    emitter.dispose();
  };

  return { event, fire };
}

/** Failure exit code when no exit status or recognized signal is available (matches OpenSSH). */
export const UNKNOWN_REMOTE_EXIT_CODE = 255;

function resolveSignalNumber(signal: string | number | null | undefined): number | undefined {
  if (typeof signal === "number") {
    return Number.isInteger(signal) && signal > 0 && signal < 128 ? signal : undefined;
  }
  if (typeof signal !== "string") {
    return undefined;
  }
  const trimmed = signal.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (/^\d+$/u.test(trimmed)) {
    const parsed = Number(trimmed);
    return Number.isInteger(parsed) && parsed > 0 && parsed < 128 ? parsed : undefined;
  }
  const upper = trimmed.toUpperCase();
  const normalizedSignal = upper.startsWith("SIG") ? upper : `SIG${upper}`;
  if (Object.hasOwn(constants.signals, normalizedSignal)) {
    const signalNumber = constants.signals[normalizedSignal as keyof typeof constants.signals];
    if (typeof signalNumber === "number") {
      return signalNumber;
    }
  }
  return undefined;
}

/**
 * Normalizes `child_process` and `ssh2` exit/close arguments into a single exit code.
 *
 * Preserves `0` only when `code === 0` and no termination signal is present (treating null,
 * undefined, blank strings, and null signal `0` as absent). Preserves non-zero integer codes,
 * maps named POSIX/ssh2 signals and positive numeric signals (`1..127`) to `128 + signalNumber`,
 * and falls back to `255` for unknown or missing exit states.
 */
export function resolveRemoteExitCode(
  code: number | null | undefined,
  signal?: string | number | null,
): number {
  const hasSignal =
    (typeof signal === "string" && signal.trim().length > 0) ||
    (typeof signal === "number" && signal !== 0);

  if (typeof code === "number" && Number.isInteger(code)) {
    if (code !== 0) {
      return code;
    }
    if (!hasSignal) {
      return 0;
    }
  }

  const signalNumber = resolveSignalNumber(signal);
  return signalNumber !== undefined ? 128 + signalNumber : UNKNOWN_REMOTE_EXIT_CODE;
}
