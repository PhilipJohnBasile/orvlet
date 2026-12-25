// The agent's "open in editor" and "show in Finder" commands (specs/app-control-tools.md, "Host
// helpers") run through IPlatformService, the same path as the project header's editor button and
// the task menu's "Open in Finder". The result is what the platform reported; nothing is assumed.
import type { EditorInfo, IPlatformService } from "@orvlet/shared";
import type { AppControlApplyResult } from "@/app-control/appControlCommands.js";
import { isFileManagerOpenTarget } from "@/lib/openWithEditors.js";

export interface AppControlPlatformDeps {
  platform: Pick<IPlatformService, "getInstalledEditors" | "openInEditor" | "openInFileManager">;
  /** A remote project's paths are not paths on this Mac. */
  isRemoteWorkspace: boolean;
  /** The editor the user last chose in the project header, if any. */
  preferredEditorId: () => string | null;
}

const REMOTE_MESSAGE =
  "This project is on a remote host, so its files are not on this Mac. Use the editor button in the project header, which connects the editor to the host.";

function matches(editor: EditorInfo, requested: string): boolean {
  const wanted = requested.trim().toLowerCase();
  return editor.id.toLowerCase() === wanted || editor.name.toLowerCase() === wanted || editor.name.toLowerCase().includes(wanted);
}

function failure(message: string): AppControlApplyResult {
  return { ok: false, message };
}

export function createAppControlPlatformActions(deps: AppControlPlatformDeps) {
  return {
    async openInEditor(path: string, requested?: string): Promise<AppControlApplyResult> {
      if (deps.isRemoteWorkspace) return failure(REMOTE_MESSAGE);
      let installed: EditorInfo[];
      try {
        installed = await deps.platform.getInstalledEditors();
      } catch (error) {
        return failure(`Could not list the installed editors: ${error instanceof Error ? error.message : String(error)}`);
      }
      const editors = installed.filter((editor) => !isFileManagerOpenTarget(editor));
      let editor: EditorInfo | undefined;
      if (requested) {
        editor = editors.find((candidate) => matches(candidate, requested));
        if (!editor) {
          const names = editors.map((candidate) => candidate.name).join(", ");
          return failure(`${requested} is not installed.${names ? ` Installed editors: ${names}.` : ""}`);
        }
      } else {
        const preferred = deps.preferredEditorId();
        editor = editors.find((candidate) => candidate.id === preferred) ?? editors[0];
      }
      if (!editor) return failure("No code editor was found on this Mac.");
      const result = await deps.platform.openInEditor(editor.id, path);
      return result.success
        ? { ok: true, message: `Opened ${path} in ${editor.name}.` }
        : failure(`${editor.name} did not open ${path}${result.error ? `: ${result.error}` : "."}`);
    },

    async revealPath(path: string): Promise<AppControlApplyResult> {
      if (deps.isRemoteWorkspace) return failure(REMOTE_MESSAGE);
      // "finder" selects a file in its folder and opens a folder (the task menu's Open in Finder).
      const finder = await deps.platform.openInEditor("finder", path);
      if (finder.success) return { ok: true, message: `Showed ${path} in Finder.` };
      const fallback = await deps.platform.openInFileManager(path);
      return fallback.success
        ? { ok: true, message: `Opened ${path} in the file manager.` }
        : failure(`Finder did not show ${path}${fallback.error ?? finder.error ? `: ${fallback.error ?? finder.error}` : "."}`);
    },
  };
}
