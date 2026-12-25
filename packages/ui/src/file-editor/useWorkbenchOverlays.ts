// Editor overlays fed from outside the document: next-edit locations across dependent files
// (specs/next-edit-suggestions.md) and where agents are working in the file
// (specs/ghost-caret-indicators.md). Installs their CodeMirror extensions and hands them updates.
import { useEffect, type RefObject } from "react";
import { Prec, type Extension } from "@codemirror/state";
import { keymap, type EditorView } from "@codemirror/view";
import { yCollab, yUndoManagerKeymap } from "y-codemirror.next";
import type { Awareness } from "y-protocols/awareness";
import type * as Y from "yjs";
import { agentCarets, setAgentCarets } from "./codemirror/agentCarets.js";
import { nextEditHint, type NextEditHintSource } from "./codemirror/nextEditHint.js";
import { inlineNextAction } from "./codemirror/inlineNextAction.js";
import type { InlineNextActionSource } from "./inlineNextActionSource.js";
import type { AgentPresence } from "./agentPresence.js";

/** The shared text of a co-edited file (specs/collab-coediting.md). */
export interface CoeditBinding {
  text: Y.Text;
  awareness: Awareness;
  undoManager: Y.UndoManager;
}

/** The editor bound to a shared text: remote cursors, remote changes, and undo of the host's own edits. */
export function coeditExtension(binding: CoeditBinding): Extension {
  return [yCollab(binding.text, binding.awareness, { undoManager: binding.undoManager }), Prec.highest(keymap.of(yUndoManagerKeymap))];
}

export function useWorkbenchOverlays(input: {
  coedit: CoeditBinding | null;
  nextEdit: NextEditHintSource | null;
  nextAction?: InlineNextActionSource | null;
  presences: readonly AgentPresence[] | null;
  /** The version on disk; a reload creates a fresh state that needs the carets again. */
  baseVersion: string;
  viewRef: RefObject<EditorView | null>;
  reconfigure(key: "nextEdit" | "agentCarets" | "coedit", extension: Extension): void;
}): void {
  const { coedit, nextEdit, nextAction, presences, baseVersion, viewRef, reconfigure } = input;
  // The editor's text is bound to the shared text; undo is the host's own edits only (a Yjs undo manager).
  useEffect(() => {
    reconfigure("coedit", coedit ? coeditExtension(coedit) : []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coedit]);
  useEffect(() => {
    reconfigure("nextEdit", [nextEdit ? nextEditHint(nextEdit) : [], nextAction ? inlineNextAction(nextAction, (view) => Boolean(nextEdit?.blocked(view.state))) : []]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nextEdit, nextAction]);

  const caretsEnabled = presences !== null;
  useEffect(() => {
    reconfigure("agentCarets", caretsEnabled ? agentCarets() : []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [caretsEnabled]);
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !presences) return;
    view.dispatch({ effects: setAgentCarets.of({ presences, now: Date.now() }) });
  }, [presences, baseVersion, viewRef]);
}
