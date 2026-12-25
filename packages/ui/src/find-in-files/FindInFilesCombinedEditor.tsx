// One combined view; accepted full-file text remains in useFileEditorDraftStore.
import { useEffect, useRef } from "react";
import { Compartment, EditorState, Prec, StateField } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, keymap, type DecorationSet } from "@codemirror/view";
import { selectSelectionMatches } from "@codemirror/search";
import { coreEditorExtensions } from "@/file-editor/codemirror/editorExtensions.js";
import { orvletEditorTheme } from "@/file-editor/codemirror/theme.js";
import { useFileEditorDraftStore } from "@/lib/fileEditor.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import { DEFAULT_THEME_PREFERENCE, resolveTheme } from "@/useTheme.js";
import { useOrvletStoreWithDefault } from "@/store/StoreProvider.js";
import { changeExcerptProjection, createExcerptProjection, type ExcerptProjection, type ExcerptSource } from "./findExcerptProjection.js";

class ExcerptHeader extends WidgetType {
  constructor(readonly path: string, readonly line: number, readonly fullDraftLabel: string | null) { super(); }
  eq(other: ExcerptHeader) { return this.path === other.path && this.line === other.line && this.fullDraftLabel === other.fullDraftLabel; }
  toDOM() {
    const element = document.createElement("div");
    element.className = "border-y border-border bg-background px-2 py-1 text-ui-xs text-foreground-subtle";
    element.dataset.findExcerptPath = this.path;
    element.dataset.findExcerptLine = String(this.line);
    element.textContent = `${this.path}:${this.line}${this.fullDraftLabel ? ` — ${this.fullDraftLabel}` : ""}`;
    return element;
  }
  ignoreEvent() { return true; }
}

function decorations(projection: ExcerptProjection, fullDraftLabel: string): DecorationSet {
  const ranges = projection.excerpts.map((excerpt) => {
    return Decoration.widget({ widget: new ExcerptHeader(excerpt.path, excerpt.sourceLine, excerpt.fullDraft ? fullDraftLabel : null), block: true, side: -1 }).range(excerpt.from);
  });
  for (const mark of projection.marks) ranges.push(Decoration.mark({ class: "cm-find-in-files-result-match" }).range(mark.from, mark.to));
  return Decoration.set(ranges, true);
}

export function FindInFilesCombinedEditor({ sources, sourceKey, fullDraftLabel, onReset, onRefused, onSave }: {
  sources: readonly ExcerptSource[];
  sourceKey: string;
  fullDraftLabel: string;
  onReset(): void;
  onRefused(): void;
  onSave(): void;
}) {
  const host = useRef<HTMLDivElement | null>(null);
  const view = useRef<EditorView | null>(null);
  const field = useRef<StateField<ExcerptProjection> | null>(null);
  const themeCompartment = useRef<Compartment | null>(null);
  const latest = useRef({ sources, fullDraftLabel, onReset, onRefused, onSave });
  latest.current = { sources, fullDraftLabel, onReset, onRefused, onSave };
  const theme = useOrvletStoreWithDefault((state) => state.theme, DEFAULT_THEME_PREFERENCE);
  const settings = useOrvletStoreWithDefault((state) => state.codePreviewSettings, DEFAULT_CODE_PREVIEW_SETTINGS);
  const dark = resolveTheme(theme) !== "light";

  const rebuild = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!host.current) return;
    const build = () => {
      view.current?.destroy();
      const initial = createExcerptProjection(latest.current.sources);
      const projectionField = StateField.define<ExcerptProjection>({
        create: () => initial,
        update: (value, transaction) => transaction.docChanged ? changeExcerptProjection(value, transaction.changes) ?? value : value,
      });
      const decorationField = StateField.define<DecorationSet>({
        create: () => decorations(initial, latest.current.fullDraftLabel),
        update: (value, transaction) => transaction.docChanged ? decorations(transaction.state.field(projectionField), latest.current.fullDraftLabel) : value,
        provide: (value) => EditorView.decorations.from(value),
      });
      const compartment = new Compartment();
      const editor = new EditorView({
        parent: host.current!,
        state: EditorState.create({ doc: initial.text, extensions: [
          coreEditorExtensions(), projectionField, decorationField,
          compartment.of(orvletEditorTheme({ dark, fontSizePx: settings.fontSizePx })),
          EditorView.theme({ "&": { height: "100%" }, ".cm-scroller": { overflow: "auto" } }),
          EditorView.baseTheme({ ".cm-find-in-files-result-match": { backgroundColor: "var(--color-find-highlight)", borderRadius: "2px" } }),
          EditorView.contentAttributes.of({ "data-testid": "find-in-files-combined-editor" }),
          Prec.high(keymap.of([
            { key: "Mod-Shift-l", run: selectSelectionMatches },
            { key: "Mod-s", run: () => { latest.current.onSave(); return true; } },
          ])),
          EditorState.transactionFilter.of((transaction) => {
            if (!transaction.docChanged) return transaction;
            const prior = transaction.startState.field(projectionField);
            const drafts = useFileEditorDraftStore.getState().drafts;
            if (Object.entries(prior.sourceTexts).some(([key, text]) => drafts[key]?.text !== text) || !changeExcerptProjection(prior, transaction.changes)) {
              latest.current.onRefused();
              return [];
            }
            return transaction;
          }),
          EditorView.updateListener.of((update) => {
            if (!update.docChanged) return;
            const projection = update.state.field(projectionField);
            // One accepted transition for every file in a multi-cursor transaction.
            useFileEditorDraftStore.setState((state) => {
              const drafts = { ...state.drafts };
              for (const [key, text] of Object.entries(projection.sourceTexts)) {
                const draft = drafts[key];
                if (draft && draft.text !== text) drafts[key] = { ...draft, text };
              }
              return { drafts };
            });
          }),
        ] }),
      });
      view.current = editor;
      field.current = projectionField;
      themeCompartment.current = compartment;
    };
    rebuild.current = build;
    build();
    return () => {
      view.current?.destroy(); view.current = null; field.current = null; themeCompartment.current = null; rebuild.current = null;
    };
    // A source set gets one view/history. Owner changes below fence and reset derived history.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceKey]);

  useEffect(() => {
    if (!view.current || !field.current) return;
    const projection = view.current.state.field(field.current);
    if (sources.some((source) => projection.sourceTexts[source.key] !== source.text)) {
      rebuild.current?.();
      latest.current.onReset();
    }
  }, [sources]);
  useEffect(() => {
    if (view.current && themeCompartment.current) view.current.dispatch({ effects: themeCompartment.current.reconfigure(orvletEditorTheme({ dark, fontSizePx: settings.fontSizePx })) });
  }, [dark, settings.fontSizePx]);
  return <div ref={host} className="h-full min-h-0" data-testid="find-in-files-combined-editor-host" data-file-editor />;
}
