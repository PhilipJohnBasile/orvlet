// Language choice of the file editor's CodeMirror view (specs/file-editor.md, "Code editor" and
// "Installed TextMate grammars"): Tree-sitter in a worker when a bundled grammar exists, else an
// installed TextMate grammar, else a Lezer mode, else plain text.
import { useEffect } from "react";
import type { Extension } from "@codemirror/state";
import { useEditorAddons } from "@/editor-addons/editorAddonsClient.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { treeSitterLanguageData } from "./codemirror/editorExtensions.js";
import { createTreeSitterWorker, syntaxEngine } from "./codemirror/editorSetup.js";
import { applyFallbackLanguage } from "./codemirror/fallbackLanguage.js";
import { bracketIndentService, treeSitterHighlighting } from "./codemirror/treeSitterHighlighting.js";
import { treeSitterLanguageForFileName } from "./codemirror/treeSitterLanguages.js";

/** Keeps the view's language compartment in step with the file name and the installed grammars. */
export function useEditorLanguage(fileName: string, applyLanguage: (extension: Extension) => void): void {
  const editorAddonsService = useOptionalBaseWorkspaceServices()?.pluginManagementService ?? null;
  const installedAddons = useEditorAddons(editorAddonsService);
  // Re-choose the language only when the set of installed grammars changes, not on every refresh.
  const installedGrammarKey = (installedAddons.list?.addons ?? []).filter((addon) => addon.kind === "grammar").map((addon) => addon.id).join("|");

  useEffect(() => {
    let cancelled = false;
    const fallback = () =>
      applyFallbackLanguage({
        service: editorAddonsService,
        fileName,
        isCancelled: () => cancelled,
        apply: applyLanguage,
      });
    const treeSitterId = treeSitterLanguageForFileName(fileName);
    if (treeSitterId) {
      applyLanguage([
        syntaxEngine(`tree-sitter:${treeSitterId}`),
        treeSitterLanguageData(treeSitterId),
        bracketIndentService(treeSitterId),
        treeSitterHighlighting({
          languageId: treeSitterId,
          createWorker: createTreeSitterWorker,
          onUnavailable: () => {
            if (!cancelled) queueMicrotask(fallback);
          },
        }),
      ]);
    } else {
      applyLanguage(syntaxEngine("plain"));
      fallback();
    }
    return () => {
      cancelled = true;
    };
    // Installing or removing a grammar in this window re-runs the choice for the open file.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileName, editorAddonsService, installedGrammarKey]);
}
