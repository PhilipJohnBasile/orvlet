// The editor's language when no bundled Tree-sitter grammar covers a file (specs/file-editor.md,
// "Installed TextMate grammars"): an installed TextMate grammar in its own worker, else the Lezer
// mode for the file name, else plain text. An installed grammar that fails or stalls falls back to
// the Lezer mode.
import type { Extension } from "@codemirror/state";
import { loadInstalledGrammarForFile, type EditorAddonsService } from "@/editor-addons/editorAddonsClient.js";
import { logger } from "@/logger.js";
import { createTextMateWorker, lezerLanguage, syntaxEngine } from "./editorSetup.js";
import { textMateHighlighting } from "./textMateHighlighting.js";

export function applyFallbackLanguage(options: {
  service: EditorAddonsService | null;
  fileName: string;
  isCancelled: () => boolean;
  apply: (extension: Extension) => void;
}): void {
  const { service, fileName, isCancelled, apply } = options;
  const lezer = () => {
    void lezerLanguage(fileName)
      .then((language) => {
        if (!isCancelled()) apply(language ? [syntaxEngine("lezer"), language] : syntaxEngine("plain"));
      })
      .catch((error: unknown) => logger.warn("[FileEditor] loading the language mode failed", { error: String(error) }));
  };
  void loadInstalledGrammarForFile(service, fileName)
    .then((installed) => {
      if (isCancelled()) return;
      if (!installed) {
        lezer();
        return;
      }
      apply([
        syntaxEngine(`textmate:${installed.scopeName}`),
        textMateHighlighting({
          grammar: installed.grammar,
          createWorker: createTextMateWorker,
          onUnavailable: (reason) => {
            logger.warn("[FileEditor] an installed grammar stopped; using the built-in highlighter", { reason });
            if (!isCancelled()) queueMicrotask(lezer);
          },
        }),
      ]);
    })
    .catch(() => lezer());
}
