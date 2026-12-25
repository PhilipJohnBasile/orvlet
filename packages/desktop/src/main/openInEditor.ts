import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { revealsInFinder } from "./desktopRevealPath.js";
import { shell } from "electron";
import type { OpenInEditorOptions } from "@orvlet/shared";
import { planEditorOpen, type EditorOpenStep } from "./editorOpenPlan.js";
import {
  defaultConfirmExecutableFileOpen,
  isExecutableFilePath,
  isScriptRunnerApplication,
  type ConfirmExecutableFileOpen,
} from "./file-open-apps/executableOpenGuard.js";
import { openDesktopPath } from "./file-open-apps/openDesktopPath.js";
import { logger } from "./logger.js";

type PathKind = "file" | "directory" | "unknown";

interface OpenInEditorResult {
  success: boolean;
  error?: string;
  cancelled?: boolean;
}

export interface OpenInEditorDeps {
  confirmExecutableOpen?: ConfirmExecutableFileOpen;
  platform?: NodeJS.Platform;
}

const EDITOR_SCRIPT_RUNNER_BUNDLE_IDS: Readonly<Record<string, string>> = {
  terminal: "com.apple.Terminal",
  iterm2: "com.googlecode.iterm2",
  ghostty: "com.mitchellh.ghostty",
  warp: "dev.warp.warp-stable",
};

const stringifyError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const execFileAsync = (file: string, args: string[]): Promise<void> =>
  new Promise((resolve, reject) => {
    execFile(file, args, (error) => (error ? reject(error) : resolve()));
  });

async function detectPathKind(path: string): Promise<PathKind> {
  try {
    const stats = await stat(path);
    if (stats.isFile()) return "file";
    if (stats.isDirectory()) return "directory";
  } catch {
    // A path that is not local (or not there) stays unknown; the plan decides what to do.
  }
  return "unknown";
}

async function runStep(
  step: EditorOpenStep,
  platform: NodeJS.Platform,
  confirmExecutableOpen: ConfirmExecutableFileOpen,
): Promise<"opened" | "cancelled"> {
  if (step.kind === "exec") {
    await execFileAsync(step.file, step.args);
    return "opened";
  }
  if (step.kind === "showItemInFolder") {
    shell.showItemInFolder(step.path);
    return "opened";
  }
  // The only openPath plan is Finder. Never launch the default app for a bundle.
  if (platform === "darwin") {
    const target = await realpath(step.path).catch(() => null);
    if (!target || await revealsInFinder(target, step.path)) {
      shell.showItemInFolder(step.path);
      return "opened";
    }
    const error = await openDesktopPath(target, platform);
    if (error) throw new Error(error);
    return "opened";
  }
  if (await isExecutableFilePath(step.path, platform)) {
    if (!(await confirmExecutableOpen(step.path))) {
      return "cancelled";
    }
  }
  const error = await openDesktopPath(step.path, platform);
  if (error) throw new Error(error);
  return "opened";
}

/**
 * Open the path with the chosen editor (specs/external-editor.md, "Open in editor"): the editor's
 * CLI first (at `options.line`/`column` when the editor supports it), then `open -a <app>`.
 */
export async function openInEditor(
  editorId: string,
  path: string,
  options?: OpenInEditorOptions,
  deps: OpenInEditorDeps = {},
): Promise<OpenInEditorResult> {
  const platform = deps.platform ?? process.platform;
  const pathKind = options?.remoteTarget ? "unknown" : await detectPathKind(path);
  const plan = planEditorOpen({
    editorId,
    path,
    pathKind,
    options,
    platform,
  });
  if (!plan.ok) return { success: false, error: plan.error };
  const confirm = deps.confirmExecutableOpen ?? defaultConfirmExecutableFileOpen;

  if (!options?.remoteTarget) {
    const runnerIdentity = EDITOR_SCRIPT_RUNNER_BUNDLE_IDS[editorId] ?? editorId;
    if (
      isScriptRunnerApplication(runnerIdentity, platform) &&
      (pathKind !== "directory" || (await isExecutableFilePath(path, platform)))
    ) {
      if (!(await confirm(path))) {
        return { success: true, cancelled: true };
      }
    }
  }

  const errors: string[] = [];
  for (const step of plan.steps) {
    try {
      const outcome = await runStep(step, platform, confirm);
      return outcome === "cancelled" ? { success: true, cancelled: true } : { success: true };
    } catch (error) {
      errors.push(stringifyError(error));
    }
  }
  logger.warn("[editors] opening the editor failed", { editorId, path, errors });
  return { success: false, error: errors.at(-1) ?? "The editor could not be opened" };
}
