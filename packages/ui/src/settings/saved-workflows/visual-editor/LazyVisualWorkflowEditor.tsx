import { lazy, Suspense, type ComponentProps } from "react";
import type { VisualWorkflowEditor as VisualWorkflowEditorImpl } from "@/settings/saved-workflows/visual-editor/VisualWorkflowEditor.js";

// The graph editor pulls in xyflow (about 365 KB of source); load it when a visual workflow is opened
// (specs/resident-memory.md, row 2842).
const LoadedVisualWorkflowEditor = lazy(async () => {
  const module = await import("@/settings/saved-workflows/visual-editor/VisualWorkflowEditor.js");
  return { default: module.VisualWorkflowEditor };
});

export function VisualWorkflowEditor(props: ComponentProps<typeof VisualWorkflowEditorImpl>) {
  return (
    <Suspense fallback={null}>
      <LoadedVisualWorkflowEditor {...props} />
    </Suspense>
  );
}
