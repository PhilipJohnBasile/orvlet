// Editable CodeMirror view for one Find in files buffer (specs/find-in-files.md).
import { useEffect, useRef } from "react";
import { Compartment, EditorState, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import type { WorkspaceFindMatch } from "@orvlet/shared";
import { coreEditorExtensions, indentExtension } from "@/file-editor/codemirror/editorExtensions.js";
import { lezerLanguage, minimalChange, syntaxEngine } from "@/file-editor/codemirror/editorSetup.js";
import { orvletEditorTheme } from "@/file-editor/codemirror/theme.js";
import { detectIndentUnit } from "@/lib/fileEditor.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import { DEFAULT_THEME_PREFERENCE, resolveTheme } from "@/useTheme.js";
import { useOrvletStoreWithDefault } from "@/store/StoreProvider.js";

export function findResultMatchRanges(text: string, matches: readonly WorkspaceFindMatch[]): Array<{ from: number; to: number }> {
  const lineStarts = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) lineStarts.push(index + 1);
  }
  const ranges: Array<{ from: number; to: number }> = [];
  for (const match of matches) {
    const startOfLine = lineStarts[match.line - 1];
    if (startOfLine === undefined || match.column < 0 || match.length <= 0) continue;
    const nextLineStart = lineStarts[match.line];
    const lineEnd = nextLineStart === undefined ? text.length : nextLineStart - 1;
    const from = startOfLine + match.column;
    const to = from + match.length;
    if (from >= startOfLine && to <= lineEnd && to <= text.length) ranges.push({ from, to });
  }
  return ranges;
}

function resultMatchDecorations(ranges: readonly { from: number; to: number }[]): Extension {
  const field = StateField.define<DecorationSet>({
    create: (state) =>
      Decoration.set(
        ranges
          .filter((range) => range.from >= 0 && range.to <= state.doc.length && range.to > range.from)
          .map((range) => Decoration.mark({ class: "cm-find-in-files-result-match" }).range(range.from, range.to)),
        true,
      ),
    update: (decorations, transaction) => (transaction.docChanged ? decorations.map(transaction.changes) : decorations),
    provide: (fieldValue) => EditorView.decorations.from(fieldValue),
  });
  return [
    field,
    EditorView.baseTheme({
      ".cm-find-in-files-result-match": {
        backgroundColor: "var(--color-find-highlight)",
        borderRadius: "2px",
      },
    }),
  ];
}

export function FindInFilesBufferEditor({
  fileName,
  text,
  matchRanges,
  onChange,
}: {
  fileName: string;
  text: string;
  matchRanges: readonly { from: number; to: number }[];
  onChange(text: string): void;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const themeCompartmentRef = useRef<Compartment | null>(null);
  const lastEmittedRef = useRef(text);
  const latestChange = useRef(onChange);
  const theme = useOrvletStoreWithDefault((state) => state.theme, DEFAULT_THEME_PREFERENCE);
  const codePreviewSettings = useOrvletStoreWithDefault((state) => state.codePreviewSettings, DEFAULT_CODE_PREVIEW_SETTINGS);
  const dark = resolveTheme(theme) !== "light";
  latestChange.current = onChange;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const language = new Compartment();
    const themeCompartment = new Compartment();
    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: text,
        extensions: [
          coreEditorExtensions(),
          themeCompartment.of(orvletEditorTheme({ dark, fontSizePx: codePreviewSettings.fontSizePx })),
          indentExtension(detectIndentUnit(text)),
          EditorView.theme({ "&": { height: "100%" }, ".cm-scroller": { overflow: "auto" } }),
          EditorView.contentAttributes.of({ "data-testid": "find-in-files-buffer-editor" }),
          resultMatchDecorations(matchRanges),
          language.of([]),
          EditorView.updateListener.of((update) => {
            if (!update.docChanged) return;
            const next = update.state.doc.toString();
            lastEmittedRef.current = next;
            latestChange.current(next);
          }),
        ],
      }),
    });
    viewRef.current = view;
    themeCompartmentRef.current = themeCompartment;
    void lezerLanguage(fileName)
      .then((extension) => {
        if (extension && viewRef.current === view) {
          view.dispatch({ effects: language.reconfigure([syntaxEngine("lezer"), extension]) });
        }
      })
      .catch(() => undefined);
    return () => {
      view.destroy();
      viewRef.current = null;
      themeCompartmentRef.current = null;
    };
    // The view is created once for the active file. Switching files destroys only the view; its
    // draft remains in the shared file-editor store.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileName]);

  useEffect(() => {
    const view = viewRef.current;
    const compartment = themeCompartmentRef.current;
    if (view && compartment) {
      view.dispatch({ effects: compartment.reconfigure(orvletEditorTheme({ dark, fontSizePx: codePreviewSettings.fontSizePx })) });
    }
  }, [dark, codePreviewSettings.fontSizePx]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || text === lastEmittedRef.current) return;
    const changes = minimalChange(view.state.doc.toString(), text);
    if (changes) {
      lastEmittedRef.current = text;
      view.dispatch({ changes });
    }
  }, [text]);

  return <div ref={hostRef} className="h-full min-h-0" data-testid="find-in-files-buffer-editor-host" data-find-buffer-path={fileName} />;
}
