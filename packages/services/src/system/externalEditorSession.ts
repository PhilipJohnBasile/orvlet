/**
 * One external editor round trip (specs/external-editor.md): write the draft to a private
 * temporary file, run the editor on it without a shell, wait for it to exit, read the file back and
 * remove the temporary folder. The caller (Main) resolves which editor to run.
 */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExternalEditorCommand, ExternalEditorResult } from "@orvlet/shared";

export const EXTERNAL_EDITOR_MAX_BYTES = 1024 * 1024;
export const EXTERNAL_EDITOR_TIMEOUT_MS = 6 * 60 * 60 * 1000;

export interface ExternalEditorSessionOptions {
  editor: ExternalEditorCommand;
  text: string;
  env?: NodeJS.ProcessEnv;
  /** Folder that receives the private temporary folder; defaults to `os.tmpdir()`. */
  tempRoot?: string;
  timeoutMs?: number;
  /** Called once the editor process started (tests and logs). */
  onStarted?: (info: { pid: number | undefined; filePath: string }) => void;
}

function stripOneTrailingNewline(original: string, edited: string): string {
  // Editors commonly add a final newline on save; drop one unless the draft already ended with one.
  if (!original.endsWith("\n") && edited.endsWith("\n")) {
    return edited.endsWith("\r\n") ? edited.slice(0, -2) : edited.slice(0, -1);
  }
  return edited;
}

function waitForExit(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv | undefined,
  timeoutMs: number,
  onStarted: ((pid: number | undefined) => void) | undefined,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error; timedOut?: boolean }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: { code: number | null; signal: NodeJS.Signals | null; error?: Error; timedOut?: boolean }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const child = spawn(command, args, { env, stdio: "ignore" });
    const timer = setTimeout(() => {
      // The editor is not killed: it may hold other unsaved work of the user.
      child.unref();
      finish({ code: null, signal: null, timedOut: true });
    }, timeoutMs);
    child.once("spawn", () => onStarted?.(child.pid));
    child.once("error", (error) => finish({ code: null, signal: null, error }));
    child.once("exit", (code, signal) => finish({ code, signal }));
  });
}

export async function runExternalEditorSession(options: ExternalEditorSessionOptions): Promise<ExternalEditorResult> {
  const folder = await mkdtemp(join(options.tempRoot ?? tmpdir(), "orvlet-draft-"));
  const filePath = join(folder, "draft.md");
  const label = options.editor.label;
  try {
    await writeFile(filePath, options.text, { encoding: "utf8", mode: 0o600, flag: "wx" });
    const exit = await waitForExit(
      options.editor.command,
      [...options.editor.args, filePath],
      options.env,
      options.timeoutMs ?? EXTERNAL_EDITOR_TIMEOUT_MS,
      (pid) => options.onStarted?.({ pid, filePath }),
    );
    if (exit.error) {
      return { status: "failed", message: `Could not start ${label}: ${exit.error.message}` };
    }
    if (exit.timedOut) {
      return { status: "failed", message: `${label} did not close. The draft was not changed.` };
    }
    if (exit.code !== 0) {
      const how = exit.signal ? `was stopped (${exit.signal})` : `exited with status ${exit.code}`;
      return { status: "failed", message: `${label} ${how}. The draft was not changed.` };
    }
    const info = await stat(filePath);
    if (info.size > EXTERNAL_EDITOR_MAX_BYTES) {
      return { status: "failed", message: "The edited text is larger than 1 MB. The draft was not changed." };
    }
    const edited = stripOneTrailingNewline(options.text, await readFile(filePath, "utf8"));
    if (edited === options.text) return { status: "unchanged", editorLabel: label };
    return { status: "edited", text: edited, editorLabel: label };
  } catch (error) {
    return { status: "failed", message: error instanceof Error ? error.message : String(error) };
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => undefined);
  }
}
