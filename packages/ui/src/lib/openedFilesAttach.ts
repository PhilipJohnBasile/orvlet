// Offers opened-file paths to the new-task draft composer (specs/dock-file-drop.md). Kept apart
// from the intake hook so the retry rule carries no component imports and stays directly testable.
import { requestPathsAddToChat } from "./pathsAddToChat.js";

export const OPENED_FILES_ATTACH_TIMEOUT_MS = 5_000;
export const OPENED_FILES_ATTACH_INTERVAL_MS = 100;
export const OPENED_FILES_NOT_ATTACHED_MESSAGE = "The opened files could not be attached to a new task.";

/**
 * Offers the paths to the new draft composer until one takes them or the time runs out; the draft
 * composer mounts a moment after the new task starts. Resolves true when attached.
 */
export function attachOpenedFilesWhenReady(input: {
  paths: string[];
  workspaceKey: () => string | null;
  offer?: (detail: { paths: string[]; workspaceKey: string }) => boolean;
  schedule?: (callback: () => void, ms: number) => void;
  timeoutMs?: number;
  intervalMs?: number;
}): Promise<boolean> {
  const offer = input.offer ?? requestPathsAddToChat;
  const schedule = input.schedule ?? ((callback, ms) => void setTimeout(callback, ms));
  const intervalMs = input.intervalMs ?? OPENED_FILES_ATTACH_INTERVAL_MS;
  const attempts = Math.max(1, Math.ceil((input.timeoutMs ?? OPENED_FILES_ATTACH_TIMEOUT_MS) / intervalMs));
  return new Promise((resolve) => {
    let attempt = 0;
    const tryOnce = () => {
      attempt += 1;
      const workspaceKey = input.workspaceKey();
      if (workspaceKey && offer({ paths: input.paths, workspaceKey })) {
        resolve(true);
        return;
      }
      if (attempt >= attempts) {
        resolve(false);
        return;
      }
      schedule(tryOnce, intervalMs);
    };
    tryOnce();
  });
}
