import type { DragEventHandler } from "react";

/**
 * ConversationComposer Exposure to the external dialogue surface documents drop the interface.
 *
 * controller only when renderer The inner road is already composer; Not creating a second upload state machine,
 * not changed desktop continuous / web-remote-replayable the transmitted boundaries.
 */
export interface ConversationDropTargetController {
  active: boolean;
  kind: "attachment" | "workspace" | null;
  onDragOver: DragEventHandler<HTMLElement>;
  onDragLeave: DragEventHandler<HTMLElement>;
  onDrop: DragEventHandler<HTMLElement>;
}
