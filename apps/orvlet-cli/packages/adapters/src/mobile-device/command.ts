// Bounded command helpers of the device tools (specs/device-tools.md "Processes and bounds").

import type { MobileDevicePortResult } from "@orvlet/contracts";
import { runMobileDeviceCommand, type MobileCommandResult } from "@orvlet/shared/mobile-devices-node";

export const TEXT_OUTPUT_LIMIT = 256 * 1024;
export const IMAGE_OUTPUT_LIMIT = 24 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 30_000;
export const LONG_TIMEOUT_MS = 180_000;
const ERROR_TAIL_BYTES = 2_048;

export interface CommandRequest {
  file: string;
  args: readonly string[];
  timeoutMs?: number;
  maxStdoutBytes?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export function runCommand(request: CommandRequest): Promise<MobileCommandResult> {
  return runMobileDeviceCommand(request.file, request.args, {
    timeoutMs: request.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxStdoutBytes: request.maxStdoutBytes ?? TEXT_OUTPUT_LIMIT,
    maxStderrBytes: ERROR_TAIL_BYTES * 4,
    ...(request.signal ? { signal: request.signal } : {}),
    ...(request.env ? { env: request.env } : {}),
  });
}

function tail(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > ERROR_TAIL_BYTES ? `…${trimmed.slice(trimmed.length - ERROR_TAIL_BYTES)}` : trimmed;
}

/** A failed command as a port result: exit status and the last 2 KiB of its error output. */
export function commandFailure(what: string, result: MobileCommandResult): { ok: false; code: string; message: string } {
  if (result.cancelled) return { ok: false, code: "cancelled", message: `${what} was cancelled.` };
  if (result.timedOut) return { ok: false, code: "timeout", message: `${what} did not finish in time.` };
  if (result.spawnError) return { ok: false, code: "spawn_failed", message: `${what} could not start: ${result.spawnError}` };
  const detail = tail(result.stderr) || tail(result.stdout.toString("utf8"));
  const status = result.exitCode === 127 ? "the program was not found" : `exit ${result.exitCode ?? result.signal ?? "unknown"}`;
  return { ok: false, code: "command_failed", message: `${what} failed (${status})${detail ? `: ${detail}` : "."}` };
}

export function succeeded(result: MobileCommandResult): boolean {
  return !result.cancelled && !result.timedOut && !result.spawnError && result.exitCode === 0;
}

export function ok<T>(value: T): MobileDevicePortResult<T> {
  return { ok: true, value };
}

export function fail(code: string, message: string): { ok: false; code: string; message: string } {
  return { ok: false, code, message };
}

/** The last `count` lines of `text`, and whether lines were dropped. */
export function lastLines(text: string, count: number): { text: string; truncated: boolean } {
  const lines = text.replace(/\r\n/gu, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines.length <= count) return { text: lines.join("\n"), truncated: false };
  return { text: lines.slice(lines.length - count).join("\n"), truncated: true };
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}
