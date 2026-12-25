// Runs the conflict syntax analysis in the window's shared Tree-sitter worker (specs/merge-conflicts.md,
// "Syntax-aware conflict analysis"). The analysis is advisory: it never resolves or writes anything.
import { useEffect, useState } from "react";
import type { GitConflictHunk } from "@orvlet/shared";
import { createTreeSitterWorker } from "@/file-editor/codemirror/editorSetup.js";
import { parseTreeSitterResponse } from "@/file-editor/codemirror/treeSitterProtocol.js";
import type { TreeSitterWorkerLike } from "@/file-editor/codemirror/treeSitterHighlighting.js";
import { treeSitterLanguageForFileName } from "@/file-editor/codemirror/treeSitterLanguages.js";
import {
  buildConflictSyntaxTexts,
  classifyConflictSyntax,
  CONFLICT_SYNTAX_MAX_BYTES,
  type HunkSyntaxAnalysis,
} from "./conflictSyntax.js";

export type ConflictSyntaxState =
  | { status: "unsupported"; reason: string }
  | { status: "analyzing" }
  | { status: "ready"; hunks: HunkSyntaxAnalysis[] }
  | { status: "failed"; message: string };

let sequence = 0;

export function useConflictSyntax(
  path: string,
  content: string | null,
  hunks: readonly GitConflictHunk[],
  createWorker: () => TreeSitterWorkerLike = createTreeSitterWorker,
): ConflictSyntaxState {
  const languageId = treeSitterLanguageForFileName(path);
  const [state, setState] = useState<ConflictSyntaxState>({ status: "analyzing" });
  const unsupported: ConflictSyntaxState | null = !languageId
    ? { status: "unsupported", reason: "No syntax grammar is bundled for this file type." }
    : content === null || hunks.length === 0
      ? { status: "unsupported", reason: "" }
      : content.length > CONFLICT_SYNTAX_MAX_BYTES
        ? { status: "unsupported", reason: "This file is too large for syntax analysis." }
        : null;

  useEffect(() => {
    if (unsupported || !languageId || content === null) return;
    const docId = `conflict-syntax-${++sequence}`;
    let worker: TreeSitterWorkerLike | null = null;
    let active = true;
    setState({ status: "analyzing" });
    try {
      worker = createWorker();
    } catch (error) {
      setState({ status: "failed", message: error instanceof Error ? error.message : String(error) });
      return;
    }
    worker.addEventListener("message", (event: MessageEvent) => {
      const response = parseTreeSitterResponse(event.data);
      if (!active || !response || !("docId" in response) || response.docId !== docId) return;
      if (response.type === "analysis") setState({ status: "ready", hunks: classifyConflictSyntax(hunks, response.results) });
      else if (response.type === "failed") setState({ status: "failed", message: response.message });
    });
    worker.addEventListener("error", () => {
      if (active) setState({ status: "failed", message: "The syntax worker stopped." });
    });
    worker.postMessage({ type: "analyze", docId, languageId, texts: buildConflictSyntaxTexts(content, hunks) });
    return () => {
      active = false;
      worker?.terminate();
    };
    // `unsupported` is derived from the other inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [content, createWorker, hunks, languageId]);

  return unsupported ?? state;
}
