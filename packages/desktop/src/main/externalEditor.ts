/**
 * Composer ⌃G (specs/external-editor.md): resolve the user's editor and run one round trip.
 * Main runs it because it starts a GUI program on the user's behalf, like Open in.
 */
import { access, constants } from "node:fs/promises";
import { delimiter, join } from "node:path";
import {
  WAITING_EDITOR_COMMANDS,
  resolveExternalEditorCommand,
  type ExternalEditorResult,
} from "@orvlet/shared";
import { captureLoginShellEnvSnapshot, runExternalEditorSession } from "@orvlet/services/node";
import { getEditorDefsForCurrentPlatform, resolveEditorDefAppPath } from "./editors.js";
import { logger } from "./logger.js";

/** One session per window (keyed by webContents id). */
const activeSessions = new Set<number>();
let loginShellEnvPromise: Promise<Record<string, string> | null> | null = null;

function loginShellEnv(): Promise<Record<string, string> | null> {
  loginShellEnvPromise ??= captureLoginShellEnvSnapshot({ baseEnv: process.env }).catch(() => null);
  return loginShellEnvPromise;
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findOnPath(command: string, pathValue: string | undefined): Promise<string | null> {
  for (const dir of (pathValue ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, command);
    if (await isExecutable(candidate)) return candidate;
  }
  return null;
}

/** The waiting CLI of an Open in editor: on the login PATH, else inside its app bundle. */
async function resolvePreferredEditorCommand(editorId: string, pathValue: string | undefined): Promise<string | null> {
  const entry = WAITING_EDITOR_COMMANDS[editorId];
  if (!entry) return null;
  const onPath = await findOnPath(entry.command, pathValue);
  if (onPath) return onPath;
  const def = getEditorDefsForCurrentPlatform().find((editor) => editor.id === editorId);
  const appPath = def ? resolveEditorDefAppPath(def) : null;
  if (!appPath || !entry.bundleRelativeCommand) return null;
  const bundled = join(appPath, entry.bundleRelativeCommand);
  return (await isExecutable(bundled)) ? bundled : null;
}

export async function editTextInExternalEditor(
  windowKey: number,
  params: { text: string; preferredEditorId: string | null },
): Promise<ExternalEditorResult> {
  if (activeSessions.has(windowKey)) return { status: "busy" };
  activeSessions.add(windowKey);
  try {
    // Apps started from the Dock have no shell variables; fall back to the login shell's once.
    const needsShellEnv = !process.env.VISUAL?.trim() && !process.env.EDITOR?.trim();
    const shellEnv = needsShellEnv || !process.env.PATH ? await loginShellEnv() : null;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(shellEnv?.PATH ? { PATH: shellEnv.PATH } : {}),
      ...(needsShellEnv && shellEnv?.VISUAL ? { VISUAL: shellEnv.VISUAL } : {}),
      ...(needsShellEnv && shellEnv?.EDITOR ? { EDITOR: shellEnv.EDITOR } : {}),
    };
    const preferredCommand = params.preferredEditorId
      ? await resolvePreferredEditorCommand(params.preferredEditorId, env.PATH)
      : null;
    const resolution = resolveExternalEditorCommand({
      env,
      preferredEditorId: params.preferredEditorId,
      resolvePreferredCommand: () => preferredCommand,
    });
    if (!resolution.ok) return { status: "no-editor", hint: resolution.hint };
    logger.info("[external-editor] opening the draft", {
      editor: resolution.editor.label,
      source: resolution.editor.source,
    });
    const result = await runExternalEditorSession({ editor: resolution.editor, text: params.text, env });
    logger.info("[external-editor] editor closed", { editor: resolution.editor.label, status: result.status });
    return result;
  } finally {
    activeSessions.delete(windowKey);
  }
}
