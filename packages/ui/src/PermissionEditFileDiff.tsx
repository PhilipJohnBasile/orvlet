import { useEffect, useMemo, useState, type ReactNode } from "react";
import { DiffViewer } from "@/components/ui/diff-viewer.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import type { CodePreviewSettings } from "@/lib/codePreviewSettings.js";
import { getFileDisplayPath } from "@/lib/fileDisplay.js";
import { readPermissionEditTarget, resolvePermissionEditPath } from "@/lib/permissionEditDiff.js";
import { logger } from "@/logger.js";
import { resolveTheme, type Theme } from "@/useTheme.js";

/** Same limit as a small source file preview; larger files keep the fragment preview. */
const PERMISSION_DIFF_MAX_BYTES = 512 * 1024;

type DiffState =
  | { status: "loading" }
  | { status: "ready"; before: string; after: string }
  | { status: "unavailable" };

/**
 * Edit approvals show the whole-file diff with the side pane's renderer (unified, old then new,
 * real line numbers and context lines), expanded. When the file cannot be read or the edit no longer
 * applies, the caller's fragment preview (`fallback`) is shown instead.
 */
export function PermissionEditFileDiff({
  input,
  workspacePath,
  workspaceIdentity,
  theme,
  codePreviewSettings,
  fallback,
}: {
  input: unknown;
  workspacePath: string;
  workspaceIdentity?: string;
  theme: Theme;
  codePreviewSettings: CodePreviewSettings;
  fallback: ReactNode;
}) {
  const target = useMemo(() => readPermissionEditTarget(input), [input]);
  const { fileService } = useWorkspaceServices(workspacePath, undefined, workspaceIdentity);
  const [state, setState] = useState<DiffState>({ status: "loading" });
  const absolutePath = target ? resolvePermissionEditPath(target.filePath, workspacePath) : null;

  useEffect(() => {
    if (!target || !absolutePath) {
      setState({ status: "unavailable" });
      return;
    }
    let disposed = false;
    setState({ status: "loading" });
    void fileService
      .readTextFile({ path: absolutePath, offset: 0, length: PERMISSION_DIFF_MAX_BYTES })
      .then((result) => {
        if (disposed) return;
        if (result.isBinary || result.truncated) {
          setState({ status: "unavailable" });
          return;
        }
        const after = target.apply(result.content);
        setState(
          after === null
            ? { status: "unavailable" }
            : { status: "ready", before: result.content, after },
        );
      })
      .catch((error: unknown) => {
        if (disposed) return;
        // A file that does not exist yet (Write creating it) diffs against empty contents.
        const after = target.apply(null);
        if (after !== null) {
          setState({ status: "ready", before: "", after });
          return;
        }
        logger.warn(
          "[PermissionEditFileDiff] could not read the file for the approval diff",
          error,
        );
        setState({ status: "unavailable" });
      });
    return () => {
      disposed = true;
    };
  }, [absolutePath, fileService, target]);

  const files = useMemo(() => {
    if (state.status !== "ready" || !absolutePath) return null;
    const name = getFileDisplayPath(absolutePath, workspacePath);
    return {
      oldFile: {
        name,
        contents: state.before,
        cacheKey: `permission-old:${absolutePath}:${state.before.length}`,
      },
      newFile: {
        name,
        contents: state.after,
        cacheKey: `permission-new:${absolutePath}:${state.after.length}`,
      },
    };
  }, [absolutePath, state, workspacePath]);

  if (state.status === "unavailable" || !target) return <>{fallback}</>;
  if (!files) return null;

  return (
    <div className="flex flex-col gap-1" data-testid="permission-edit-diff">
      <p className="truncate font-mono text-ui-sm text-foreground-subtle">{files.newFile.name}</p>
      <div className="max-h-80 overflow-auto rounded-xl border border-border bg-background">
        <DiffViewer
          oldFile={files.oldFile}
          newFile={files.newFile}
          diffClassName="block"
          fontSizePx={codePreviewSettings.fontSizePx}
          lightTheme={codePreviewSettings.lightTheme}
          darkTheme={codePreviewSettings.darkTheme}
          themeType={resolveTheme(theme) === "light" ? "light" : "dark"}
        />
      </div>
    </div>
  );
}
