// Resolving a pinned AST declaration in the window's shared Tree-sitter worker
// (specs/composer-context-pins.md, ledger row 1169). Each call uses its own request id, so several
// pins resolve in parallel without seeing each other's answers.
import { createTreeSitterWorker } from "@/file-editor/codemirror/editorSetup.js";
import type { TreeSitterWorkerLike } from "@/file-editor/codemirror/treeSitterHighlighting.js";
import { parseTreeSitterResponse } from "@/file-editor/codemirror/treeSitterProtocol.js";
import type { TreeSitterLanguageId } from "@/file-editor/codemirror/treeSitterLanguages.js";
import type { SymbolBoundary } from "@/file-editor/codemirror/treeSitterSyntaxOutline.js";

let sequence = 0;

export interface ResolveSymbolRequest {
  languageId: TreeSitterLanguageId;
  text: string;
  /** 0-based row of the cursor at pin time. */
  row?: number;
  /** The declaration name to find again after the file moved. */
  name?: string;
}

/** The declaration's live bounds and text, or null when the grammar has no such declaration. */
export function resolveSymbolInWorker(
  request: ResolveSymbolRequest,
  createWorker: () => TreeSitterWorkerLike = createTreeSitterWorker,
  timeoutMs = 15_000,
): Promise<SymbolBoundary | null> {
  const docId = `context-pin-${++sequence}`;
  let worker: TreeSitterWorkerLike | null = null;
  return new Promise((resolve, reject) => {
    const done = (fn: () => void) => {
      clearTimeout(timer);
      worker?.terminate();
      fn();
    };
    const timer = setTimeout(() => done(() => reject(new Error("The syntax worker did not answer."))), timeoutMs);
    try {
      worker = createWorker();
    } catch (error) {
      clearTimeout(timer);
      reject(error);
      return;
    }
    worker.addEventListener("message", (event: MessageEvent) => {
      const response = parseTreeSitterResponse(event.data);
      if (!response || !("docId" in response) || response.docId !== docId) return;
      if (response.type === "declaration") done(() => resolve(response.boundary));
      else if (response.type === "failed") done(() => reject(new Error(response.message)));
    });
    worker.addEventListener("error", () => done(() => reject(new Error("The syntax worker stopped."))));
    worker.postMessage({
      type: "declaration",
      docId,
      languageId: request.languageId,
      text: request.text,
      ...(request.row === undefined ? {} : { row: request.row }),
      ...(request.name === undefined ? {} : { name: request.name }),
    });
  });
}
