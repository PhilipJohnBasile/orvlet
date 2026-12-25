// Row 3494 (specs/sessionpane-decomposition-row3494.md): JSX section split.
// The drag-over overlay for SessionPane, extracted verbatim. Pure render
// helper: no hooks, all state stays in SessionPane.
import { Hand } from "lucide-react";
import type { IntlShape } from "@/ModelTrajectoryPaneParts.js";
import type { ConversationDropTargetController } from "@/v4/composer/conversationDropTarget.js";

export function SessionPaneDropOverlay({
  controller,
  intl,
}: {
  controller: ConversationDropTargetController | null | undefined;
  intl: IntlShape;
}) {
  if (!controller?.active) return null;
  return (
    <div className="pointer-events-none absolute inset-0 z-50 flex items-center justify-center bg-accent/55 backdrop-blur-sm">
      <div className="flex items-center gap-2 rounded-full border border-border bg-accent px-4 py-2 text-ui-base text-foreground shadow-sm">
        <Hand className="size-4 text-foreground" />
        <span>
          {intl.formatMessage({
            id: controller.kind === "workspace" ? "chat.composer.workspaceFileDragHint" : "chat.attachments.dragHint",
          })}
        </span>
      </div>
    </div>
  );
}
