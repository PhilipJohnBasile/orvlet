// Git uncommitted-line, blame, and debug breakpoint gutter attachments for CodeEditorView.
import { useEffect, type MutableRefObject, type RefObject } from "react";
import type { Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { IGitService } from "@orvlet/services";
import type { BlameLabels } from "@/lib/codeViewerBlame.js";
import { logger } from "@/logger.js";
import { debugGutter, setDebugMarks, type DebugBreakpointMark } from "./codemirror/debugGutter.js";
import { debugHover, type DebugInspector } from "./codemirror/debugHover.js";
import type { EditorCompartments } from "./codemirror/editorExtensions.js";
import {
  blameGutter,
  setGitLineMarks,
  uncommittedChangesGutter,
  uncommittedLineMarks,
} from "./codemirror/gitGutters.js";

export interface EditorDebugMarks {
  breakpoints: readonly DebugBreakpointMark[];
  executionLine: number | null;
  onToggle(line: number): void;
  /** Evaluates and expands values for hovers; null unless the program is paused (row 2685). */
  inspector?: DebugInspector | null;
}

type GitSource = Pick<IGitService, "getDiffHunks" | "getBlame">;

interface LatestGutterProps {
  blameLabels: BlameLabels;
  debug?: EditorDebugMarks | null;
  onStatus(message: string, tone: "info" | "error"): void;
}

export function useEditorGutters(input: {
  viewRef: RefObject<EditorView | null>;
  baseVersionRef: MutableRefObject<string>;
  latest: MutableRefObject<LatestGutterProps>;
  reconfigure(key: keyof EditorCompartments, extension: Extension): void;
  gitService: GitSource | null;
  workspacePath: string;
  workspaceIdentity?: string;
  path: string;
  baseVersion: string;
  showGitChangesSetting: boolean;
  showBlameSetting: boolean;
  debug: EditorDebugMarks | null;
}): void {
  const {
    viewRef,
    baseVersionRef,
    latest,
    reconfigure,
    gitService,
    workspacePath,
    workspaceIdentity,
    path,
    baseVersion,
    showGitChangesSetting,
    showBlameSetting,
    debug,
  } = input;

  // Uncommitted-line gutter from the Host's hunks, requested for each version on disk.
  const showGitChanges = showGitChangesSetting && Boolean(gitService);
  useEffect(() => {
    reconfigure("gitChanges", showGitChanges ? uncommittedChangesGutter() : []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showGitChanges]);

  useEffect(() => {
    if (!showGitChanges || !gitService) return;
    let cancelled = false;
    const version = baseVersion;
    const request = (source: "unstaged" | "staged") =>
      gitService.getDiffHunks({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        path,
        source,
      });
    void Promise.all([request("unstaged"), request("staged")])
      .then(([unstaged, staged]) => {
        const view = viewRef.current;
        if (cancelled || !view || baseVersionRef.current !== version) return;
        if (unstaged.status !== "ok" || staged.status !== "ok") return;
        const marks = uncommittedLineMarks(unstaged.file?.hunks ?? [], staged.file?.hunks ?? []);
        view.dispatch({ effects: setGitLineMarks.of(marks) });
      })
      .catch((error: unknown) =>
        logger.warn("[FileEditor] reading git changes failed", { error: String(error) }),
      );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showGitChanges, gitService, workspacePath, workspaceIdentity, path, baseVersion]);

  // Blame gutter (optional).
  const showBlame = showBlameSetting && Boolean(gitService);
  useEffect(() => {
    if (!showBlame || !gitService) {
      reconfigure("blame", []);
      return;
    }
    reconfigure(
      "blame",
      blameGutter({
        labels: latest.current.blameLabels,
        load: (range) =>
          gitService.getBlame({
            workspacePath,
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
            path,
            ...range,
          }),
        onUnavailable: (message) => latest.current.onStatus(`Blame unavailable: ${message}`, "error"),
      }),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showBlame, gitService, workspacePath, workspaceIdentity, path]);

  // Breakpoint gutter and paused line (specs/debug-workbench.md); the Host owns the breakpoints.
  const debugEnabled = Boolean(debug);
  useEffect(() => {
    reconfigure(
      "debug",
      debugEnabled
        ? [
            debugHover(() => latest.current.debug?.inspector ?? null),
            debugGutter({
              onToggle: (line) => latest.current.debug?.onToggle(line),
              onUnsavedLine: () =>
                latest.current.onStatus(
                  "Save the file first: breakpoints are set on lines of the saved file.",
                  "info",
                ),
            }),
          ]
        : [],
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debugEnabled]);

  const debugBreakpoints = debug?.breakpoints;
  const debugExecutionLine = debug?.executionLine ?? null;
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !debugEnabled) return;
    view.dispatch({
      effects: setDebugMarks.of({
        breakpoints: debugBreakpoints ?? [],
        executionLine: debugExecutionLine,
      }),
    });
  }, [debugEnabled, debugBreakpoints, debugExecutionLine, baseVersion, viewRef]);
}
