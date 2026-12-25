// Replay requests (specs/session-replay.md): menus and the command palette ask; the shell's
// EvidenceHost owns the replay dialog. Replays only read; opening one never touches the task.
import { parseSessionReplayFile, type SessionReplay } from "@orvlet/shared/session-replay";
import { requestEvidence } from "@/attempts/evidenceRequests.js";

export function requestTaskReplay(
  task: { taskId: string; workspacePath: string; workspaceIdentity?: string },
  title: string | null | undefined,
  remoteSessionId: string | null | undefined,
  exportOnLoad: boolean,
): boolean {
  return requestEvidence({
    kind: "replay",
    taskId: task.taskId,
    ...(title?.trim() ? { title: title.trim() } : {}),
    target: {
      workspacePath: task.workspacePath,
      ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
      ...(remoteSessionId ? { remoteSessionId } : {}),
    },
    ...(exportOnLoad ? { exportOnLoad: true as const } : {}),
  });
}

export function requestReplayFile(replay: SessionReplay, fileName: string): boolean {
  return requestEvidence({ kind: "replay-file", replay, fileName });
}

/**
 * "Open replay file…": the renderer's own file picker, read in the renderer and validated before
 * anything is shown. Resolves to an English error message, or null when opened or cancelled.
 */
export function pickAndOpenReplayFile(): Promise<string | null> {
  return new Promise((resolve) => {
    if (typeof document === "undefined") {
      resolve("Opening files is not available here.");
      return;
    }
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".json,application/json";
    input.style.display = "none";
    let settled = false;
    const finish = (error: string | null) => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve(error);
    };
    input.addEventListener("cancel", () => finish(null));
    input.addEventListener("change", () => {
      const file = input.files?.[0];
      if (!file) {
        finish(null);
        return;
      }
      file
        .text()
        .then((text) => {
          const parsed = parseSessionReplayFile(text);
          if (!parsed.ok) {
            finish(parsed.error);
            return;
          }
          requestReplayFile(parsed.replay, file.name);
          finish(null);
        })
        .catch(() => finish("The replay file could not be read."));
    });
    document.body.appendChild(input);
    input.click();
  });
}
