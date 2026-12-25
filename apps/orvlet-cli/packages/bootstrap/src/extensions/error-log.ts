// Recent errors of each extension, process error containment and the extension log
// (specs/extensions.md, "Loading and isolation"). Process-level and bounded.
import type { Logger } from "@orvlet/contracts";
import type { OrvletExtensionError } from "@orvlet/shared";
import { registerProcessErrorContainment } from "@orvlet/shared/process-error-containment";
import { describeError, type ExtensionErrorPhase, type LoadedExtension } from "./loader.js";

export const MAX_ERRORS_PER_EXTENSION = 20;
const MAX_TRACKED_EXTENSIONS = 200;

const errorLog = new Map<string, OrvletExtensionError[]>();
const tracked: Array<{ id: string; extension: LoadedExtension }> = [];
let unregisterContainment: (() => void) | undefined;

export function recordExtensionError(id: string, phase: ExtensionErrorPhase | "discovery", message: string): void {
  const list = errorLog.get(id) ?? [];
  list.push({ at: Date.now(), phase, message: message.slice(0, 2_000) });
  while (list.length > MAX_ERRORS_PER_EXTENSION) list.shift();
  errorLog.set(id, list);
}

export function readExtensionErrors(id: string): OrvletExtensionError[] {
  return [...(errorLog.get(id) ?? [])];
}

export function track(extension: LoadedExtension): void {
  tracked.push({ id: extension.candidate.id, extension });
  while (tracked.length > MAX_TRACKED_EXTENSIONS) tracked.shift();
  unregisterContainment ??= registerProcessErrorContainment((reason, promise) => {
    for (let index = tracked.length - 1; index >= 0; index -= 1) {
      const entry = tracked[index]!;
      if (entry.extension.owns(reason, promise)) {
        recordExtensionError(entry.id, "async", describeError(reason));
        return true;
      }
    }
    return false;
  });
}

export function recordExtensionErrorOnce(id: string, message: string): void {
  const existing = errorLog.get(id);
  if (existing?.some((error) => error.message === message)) return;
  recordExtensionError(id, "discovery", message);
}

export function hooksFor(id: string, logger?: Logger) {
  return {
    recordError: (phase: ExtensionErrorPhase, message: string) => {
      recordExtensionError(id, phase, message);
      logger?.warn("Extension error", { event: "extensions.error", module: "bootstrap.extensions", extensionId: id, phase });
    },
    log: logFor(id, logger),
  };
}

export function logFor(id: string, logger?: Logger): (...values: unknown[]) => void {
  return (...values: unknown[]) => {
    const message = values.map((value) => (typeof value === "string" ? value : safeJson(value))).join(" ");
    logger?.info("Extension log", {
      event: "extensions.log",
      module: "bootstrap.extensions",
      extensionId: id,
      message: message.slice(0, 2_000),
    });
  };
}

export function cloneJson(value: unknown): unknown {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return undefined;
  }
}

export function safeJson(value: unknown, space?: number): string {
  try {
    return JSON.stringify(value, null, space) ?? String(value);
  } catch {
    return String(value);
  }
}
