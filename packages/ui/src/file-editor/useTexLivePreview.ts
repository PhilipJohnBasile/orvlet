import { useCallback, useEffect, useReducer, useRef } from "react";
import type { IFileService } from "@orvlet/services";
import { logger } from "@/logger.js";
import {
  INITIAL_TEX_PREVIEW,
  TEX_PREVIEW_DEBOUNCE_MS,
  decodePdfBase64,
  reduceTexPreview,
  type TexPreviewState,
} from "./texPreviewState.js";

type TexService = Pick<IFileService, "compileWorkspaceTex" | "cancelWorkspaceTexCompile">;

/**
 * Recompiles the draft of a `.tex` file shortly after each edit on the Host that owns the workspace
 * (specs/file-editor.md, "Live TeX preview"). Only the newest request's answer is used; a failed
 * compile leaves the last good PDF and the draft as they were.
 */
export function useTexLivePreview(input: {
  enabled: boolean;
  fileService: TexService;
  workspaceRoot: string;
  workspaceIdentity?: string;
  path: string;
  text: string;
}): { state: TexPreviewState; recompile: () => void } {
  const { enabled, fileService, workspaceRoot, workspaceIdentity, path, text } = input;
  const [state, dispatch] = useReducer(reduceTexPreview, INITIAL_TEX_PREVIEW);
  const counter = useRef(0);
  const latest = useRef({ fileService, workspaceRoot, workspaceIdentity, path, text });
  latest.current = { fileService, workspaceRoot, workspaceIdentity, path, text };
  const available = typeof fileService.compileWorkspaceTex === "function";

  const run = useCallback(() => {
    const current = latest.current;
    if (!current.fileService.compileWorkspaceTex) return;
    counter.current += 1;
    const requestId = `tex-${counter.current}`;
    const compiledText = current.text;
    dispatch({ type: "started" });
    void current.fileService
      .compileWorkspaceTex({
        workspaceRoot: current.workspaceRoot,
        ...(current.workspaceIdentity ? { workspaceIdentity: current.workspaceIdentity } : {}),
        path: current.path,
        content: compiledText,
        requestId,
      })
      .then(
        (result) => {
          if (requestId !== `tex-${counter.current}`) return;
          dispatch({
            type: "result",
            text: compiledText,
            result,
            ...(result.status === "ok" ? { pdf: decodePdfBase64(result.pdfBase64) } : {}),
          });
        },
        (error: unknown) => {
          if (requestId !== `tex-${counter.current}`) return;
          logger.warn("[tex-preview] compile request failed", { error: error instanceof Error ? error.message : String(error) });
          dispatch({ type: "error", message: "The compile request failed." });
        },
      );
  }, []);

  useEffect(() => {
    if (!enabled) return;
    if (!available) {
      dispatch({ type: "unavailable", message: "This workspace's Host cannot compile TeX." });
      return;
    }
    const timer = setTimeout(run, TEX_PREVIEW_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [available, enabled, run, text, path]);

  useEffect(
    () => () => {
      const current = latest.current;
      if (counter.current === 0) return;
      void current.fileService.cancelWorkspaceTexCompile?.({
        workspaceRoot: current.workspaceRoot,
        ...(current.workspaceIdentity ? { workspaceIdentity: current.workspaceIdentity } : {}),
        path: current.path,
        requestId: `tex-${counter.current}`,
      });
    },
    [],
  );

  return { state, recompile: run };
}
