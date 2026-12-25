// Small pieces of the file editor's CodeMirror setup (specs/file-editor.md, "Code editor").
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { LanguageDescription } from "@codemirror/language";
import { acquireSharedTreeSitterWorker } from "./sharedTreeSitterWorker.js";
import type { TreeSitterWorkerLike } from "./treeSitterHighlighting.js";
import type { TextMateWorkerLike } from "./textMateHighlighting.js";

export function createTreeSitterWorker(): TreeSitterWorkerLike {
  return acquireSharedTreeSitterWorker(
    () => new Worker(new URL("../../workers/treeSitter.worker.ts", import.meta.url), { type: "module" }) as unknown as TreeSitterWorkerLike,
  );
}

/** One TextMate worker per editor view using an installed grammar (terminated with the view). */
export function createTextMateWorker(): TextMateWorkerLike {
  return new Worker(new URL("../../workers/textMate.worker.ts", import.meta.url), { type: "module" }) as unknown as TextMateWorkerLike;
}

/** The smallest single change turning `from` into `to` (common prefix and suffix kept). */
export function minimalChange(from: string, to: string): { from: number; to: number; insert: string } | null {
  if (from === to) return null;
  let start = 0;
  const limit = Math.min(from.length, to.length);
  while (start < limit && from.charCodeAt(start) === to.charCodeAt(start)) start += 1;
  let endFrom = from.length;
  let endTo = to.length;
  while (endFrom > start && endTo > start && from.charCodeAt(endFrom - 1) === to.charCodeAt(endTo - 1)) {
    endFrom -= 1;
    endTo -= 1;
  }
  return { from: start, to: endFrom, insert: to.slice(start, endTo) };
}

/** Which highlighter is active, for tests and diagnostics (`data-syntax-engine` on the content). */
export function syntaxEngine(name: string): Extension {
  return EditorView.contentAttributes.of({ "data-syntax-engine": name });
}

export async function lezerLanguage(fileName: string): Promise<Extension | null> {
  const { languages } = await import("@codemirror/language-data");
  const description = LanguageDescription.matchFilename(languages, fileName.split(/[\\/]/u).pop() ?? fileName);
  return description ? description.load() : null;
}
