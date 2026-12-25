// Tab to import and Tab to jump after an accepted AI completion (specs/inline-tab-completion.md,
// "Display and keys"): waits for the language server's next diagnostics, offers an "Add import"
// quick fix for a problem inside the inserted text, else the next error below the cursor.
import { LSPPlugin } from "@codemirror/lsp-client";
import { EditorSelection } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { setGhostHint } from "../ghostText.js";
import { requestCodeActions, runCodeAction } from "./codeActions.js";
import { diagnosticsPublishCount, nextErrorAfter, serverDiagnosticsAt } from "./diagnostics.js";

const WAIT_MS = 2_000;
const POLL_MS = 50;
const IMPORT_TITLE = /^(Add|Update) import\b/iu;

/** Offers the jump to the next error below the cursor, if there is one. */
export function offerJumpHint(view: EditorView): void {
  const head = view.state.selection.main.head;
  const target = nextErrorAfter(view.state, head);
  if (target === null) return;
  const line = view.state.doc.lineAt(target).number;
  view.dispatch({
    effects: setGhostHint.of({
      pos: head,
      label: `Next problem, line ${line}`,
      apply: (target_view) => {
        const next = nextErrorAfter(target_view.state, target_view.state.selection.main.head);
        if (next !== null) target_view.dispatch({ selection: EditorSelection.cursor(next), scrollIntoView: true, userEvent: "select" });
      },
    }),
  });
}

export function offerHintsAfterAccept(view: EditorView, from: number, to: number): void {
  const plugin = LSPPlugin.get(view);
  if (!plugin) return;
  const doc = view.state.doc;
  const head = view.state.selection.main.head;
  const before = diagnosticsPublishCount(view);
  plugin.client.sync();
  const started = Date.now();
  const poll = () => {
    if (!view.dom.isConnected || view.state.doc !== doc || view.state.selection.main.head !== head) return;
    if (diagnosticsPublishCount(view) === before) {
      if (Date.now() - started < WAIT_MS) setTimeout(poll, POLL_MS);
      return;
    }
    const inserted = serverDiagnosticsAt(view.state, from, to).filter((diagnostic) => (diagnostic.severity ?? 1) === 1);
    if (inserted.length === 0) {
      offerJumpHint(view);
      return;
    }
    void requestCodeActions(view, from, to, ["quickfix"])
      .then((actions) => {
        if (view.state.doc !== doc || view.state.selection.main.head !== head) return;
        const fix = actions.find((action) => IMPORT_TITLE.test(action.title));
        if (!fix) {
          offerJumpHint(view);
          return;
        }
        view.dispatch({
          effects: setGhostHint.of({
            pos: head,
            label: fix.title,
            apply: (target) => void runCodeAction(target, fix).then(() => offerJumpHint(target)),
          }),
        });
      })
      .catch(() => offerJumpHint(view));
  };
  setTimeout(poll, POLL_MS);
}
