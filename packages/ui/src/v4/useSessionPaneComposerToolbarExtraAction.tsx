// Composer toolbar extra action for SessionPane (extracted from
// SessionPane.tsx, row 3494). The memo only picks the bring-back or
// bridge button for the composer toolbar; no pane state is written.
import { useMemo, type Dispatch, type SetStateAction } from "react";
import { Button } from "@/components/ui/button.js";
import { MessagesSquareIcon } from "lucide-react";

export interface SessionPaneComposerToolbarExtraActionInput {
  selectionSideChat: boolean;
  rootSessionId: string | undefined;
  sessionId: string | null;
  hasSnapshot: boolean;
  bringBackToThread: () => void;
  setBridgeOpen: Dispatch<SetStateAction<boolean>>;
}

export function useSessionPaneComposerToolbarExtraAction({
  selectionSideChat,
  rootSessionId,
  sessionId,
  hasSnapshot,
  bringBackToThread,
  setBridgeOpen,
}: SessionPaneComposerToolbarExtraActionInput) {
  const composerToolbarExtraAction = useMemo(
    () =>
      selectionSideChat && rootSessionId && sessionId ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="side-chat-bring-back"
          className="h-7 gap-1 rounded-lg px-2 text-ui-sm text-foreground-subtle hover:text-foreground"
          onClick={() => bringBackToThread()}
        >
          Bring back to thread
        </Button>
      ) : sessionId && hasSnapshot && !selectionSideChat ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="conversation-bridge-open"
          aria-label="Ask other AIs"
          title="Ask other AIs about this conversation"
          className="h-7 w-7 gap-1 rounded-lg px-0 text-ui-sm font-normal text-foreground hover:bg-hover @[530px]/composer:w-auto @[530px]/composer:px-1.5"
          onClick={() => setBridgeOpen(true)}
        >
          <MessagesSquareIcon className="size-4 shrink-0" aria-hidden />
          <span className="hidden @[530px]/composer:inline @xl/composer:hidden">Ask AIs</span>
          <span className="hidden @xl/composer:inline">Ask other AIs</span>
        </Button>
      ) : null,
    [bringBackToThread, hasSnapshot, rootSessionId, selectionSideChat, sessionId],
  );
  return { composerToolbarExtraAction };
}
