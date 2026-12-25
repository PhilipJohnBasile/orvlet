import { useEffect, useRef, useState } from "react";
import {
  hasWorkspaceFileDragPayload,
  isWorkspaceFileDragStateEvent,
  WORKSPACE_FILE_DRAG_STATE_EVENT,
} from "@/lib/workspaceFileDrag.js";

function hasExternalFileDrag(dataTransfer: DataTransfer): boolean {
  return (
    Array.from(dataTransfer.types).includes("Files") ||
    Array.from(dataTransfer.items ?? []).some((item) => item.kind === "file")
  );
}

export function usePromptEditorDragState({
  enableWorkspaceFileDrop,
  enableExternalFileDrop,
}: {
  enableWorkspaceFileDrop: boolean;
  enableExternalFileDrop: boolean;
}) {
  const [internalDragging, setInternalDragging] = useState(false);
  const [workspaceFileDragging, setWorkspaceFileDragging] = useState(false);
  const [externalFileDragging, setExternalFileDragging] = useState(false);
  const resetDragFeedbackTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if ((!enableWorkspaceFileDrop && !enableExternalFileDrop) || typeof window === "undefined") {
      setWorkspaceFileDragging(false);
      setExternalFileDragging(false);
      return;
    }

    const clearResetDragFeedbackTimer = () => {
      if (resetDragFeedbackTimerRef.current === null) {
        return;
      }

      window.clearTimeout(resetDragFeedbackTimerRef.current);
      resetDragFeedbackTimerRef.current = null;
    };
    const resetDragFeedback = () => {
      clearResetDragFeedbackTimer();
      setWorkspaceFileDragging(false);
      setExternalFileDragging(false);
      setInternalDragging(false);
    };
    const scheduleDragFeedbackReset = () => {
      clearResetDragFeedbackTimer();
      // cancel OS The document is drawn or drawn file tree When you pull out the window, Electron/The browser does not necessarily send drop/dragend.
      // dragover It continues to trigger when the pull remains inside the window; once the heart rate stops, actively remove the input box brightly, avoiding visual feedback.
      resetDragFeedbackTimerRef.current = window.setTimeout(resetDragFeedback, 300);
    };
    const handleWorkspaceFileDragState = (event: Event) => {
      if (isWorkspaceFileDragStateEvent(event)) {
        setWorkspaceFileDragging(event.detail.dragging);
        if (event.detail.dragging) {
          scheduleDragFeedbackReset();
        } else {
          resetDragFeedback();
        }
      }
    };
    const handleGlobalDragOver = (event: DragEvent) => {
      if (!event.dataTransfer) {
        return;
      }
      // Some traction routes don’t trigger the target input box first dragover.
      // Listen to the window level dragover After that, just drag the data to be identified, all the input boxes that can be placed are displayed in advance.
      if (enableWorkspaceFileDrop && hasWorkspaceFileDragPayload(event.dataTransfer)) {
        setWorkspaceFileDragging(true);
        scheduleDragFeedbackReset();
      } else if (enableExternalFileDrop && hasExternalFileDrag(event.dataTransfer)) {
        setExternalFileDragging(true);
        scheduleDragFeedbackReset();
      }
    };
    const handleDocumentDragLeave = (event: DragEvent) => {
      if (event.relatedTarget !== null) {
        return;
      }

      resetDragFeedback();
    };

    window.addEventListener(WORKSPACE_FILE_DRAG_STATE_EVENT, handleWorkspaceFileDragState);
    window.addEventListener("dragover", handleGlobalDragOver);
    window.addEventListener("dragend", resetDragFeedback);
    window.addEventListener("drop", resetDragFeedback);
    window.addEventListener("blur", resetDragFeedback);
    if (typeof document !== "undefined") {
      document.addEventListener("dragleave", handleDocumentDragLeave);
    }
    return () => {
      clearResetDragFeedbackTimer();
      window.removeEventListener(WORKSPACE_FILE_DRAG_STATE_EVENT, handleWorkspaceFileDragState);
      window.removeEventListener("dragover", handleGlobalDragOver);
      window.removeEventListener("dragend", resetDragFeedback);
      window.removeEventListener("drop", resetDragFeedback);
      window.removeEventListener("blur", resetDragFeedback);
      if (typeof document !== "undefined") {
        document.removeEventListener("dragleave", handleDocumentDragLeave);
      }
    };
  }, [enableExternalFileDrop, enableWorkspaceFileDrop]);

  return {
    externalFileDragging,
    internalDragging,
    setExternalFileDragging,
    setInternalDragging,
    setWorkspaceFileDragging,
    workspaceFileDragging,
  };
}
