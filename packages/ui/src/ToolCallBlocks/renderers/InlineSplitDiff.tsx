// The split layout of an agent edit's inline diff (specs/native-desktop-edges.md, "Diff viewer"):
// a read-only @codemirror/merge view of the edit's hunks, with changed characters highlighted.
// Loaded only when the user chooses Split.
import { useEffect, useRef, type CSSProperties } from "react";
import { EditorState } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import { MergeView } from "@codemirror/merge";
import { patchSplitSides } from "@/lib/patchSplitSides.js";

const splitTheme = EditorView.theme({
  "&": { fontSize: "var(--inline-diff-font-size, 12px)", backgroundColor: "transparent" },
  ".cm-content": { fontFamily: "var(--font-mono, ui-monospace, monospace)" },
  ".cm-gutters": { backgroundColor: "transparent", border: "none", color: "var(--color-foreground-subtlest)" },
  ".cm-changedLine": { backgroundColor: "color-mix(in srgb, var(--color-accent, #3b82f6) 8%, transparent)" },
  ".cm-merge-a .cm-changedLine": { backgroundColor: "color-mix(in srgb, var(--color-destructive, #e5484d) 10%, transparent)" },
  ".cm-merge-b .cm-changedLine": { backgroundColor: "color-mix(in srgb, var(--color-success, #30a46c) 10%, transparent)" },
  ".cm-merge-a .cm-changedText": { backgroundColor: "color-mix(in srgb, var(--color-destructive, #e5484d) 30%, transparent)" },
  ".cm-merge-b .cm-changedText": { backgroundColor: "color-mix(in srgb, var(--color-success, #30a46c) 30%, transparent)" },
});

function sideExtensions() {
  return [EditorState.readOnly.of(true), EditorView.editable.of(false), lineNumbers(), splitTheme, EditorView.lineWrapping];
}

export default function InlineSplitDiff({ patch, fontSizePx }: { patch: string; fontSizePx?: number }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const sides = patchSplitSides(patch);
    const view = new MergeView({
      parent: host,
      a: { doc: sides.oldText, extensions: sideExtensions() },
      b: { doc: sides.newText, extensions: sideExtensions() },
      highlightChanges: true,
      gutter: true,
      collapseUnchanged: { margin: 3, minSize: 6 },
    });
    return () => view.destroy();
  }, [patch]);
  return (
    <div
      ref={hostRef}
      className="inline-split-diff"
      data-testid="inline-split-diff"
      style={fontSizePx ? ({ "--inline-diff-font-size": `${fontSizePx}px` } as CSSProperties) : undefined}
    />
  );
}
