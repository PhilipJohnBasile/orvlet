// Bounded field validation shared by the event-trigger normalizers.
import { InvalidAutomationEventTriggerError } from "./automation-event-trigger-error.js";

export function normalizeWholeTriggerSeconds(
  value: unknown,
  fallback: number,
  limits: { min: number; max: number },
  label: string,
): number {
  const seconds = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(seconds) || seconds < limits.min || seconds > limits.max) {
    throw new InvalidAutomationEventTriggerError(
      `${label} must be a whole number of seconds from ${limits.min} to ${limits.max}.`,
    );
  }
  return seconds;
}

export function validateWatcherScriptPath(script: string): string | null {
  const trimmed = script.trim();
  if (!trimmed) return "Enter the watcher script, for example scripts/watch-main.sh.";
  if (trimmed.length > 300) return "The script path is too long (at most 300 characters).";
  if (trimmed.includes("\0") || /[\r\n]/.test(trimmed)) return "The script path contains invalid characters.";
  if (trimmed.startsWith("/") || trimmed.startsWith("~") || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    return "Use a path relative to the project folder.";
  }
  if (trimmed.split(/[\\/]/).includes("..")) return "The script path cannot contain '..'.";
  return null;
}
