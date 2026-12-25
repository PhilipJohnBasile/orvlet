// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Renders mid-turn verbatim Markdown messages delivered via `send_to_user` (`tasks.sendToUser`,
// specs/mcp-server-mode.md, WS-2A) inside the owning task's transcript timeline using Orvlet's safe
// MessageResponse renderer (click-to-load remote images, workspace-confined local images, no raw HTML).
import { memo, useCallback, useState } from "react";
import { CheckIcon, CopyIcon, XIcon } from "lucide-react";
import { MessageResponse } from "@/components/ai-elements/message.js";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import {
  dismissVerbatimMessage,
  useVerbatimMessages,
} from "@/mcp-bridge/verbatimMessagesStore.js";
import type { ConversationRowRenderContext } from "@/v4/conversationRowContext.js";

function McpBridgeVerbatimMessagesImpl({
  context,
  className,
}: {
  context: ConversationRowRenderContext;
  className?: string;
}) {
  const platform = useOptionalPlatform();
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const workspaceKey = context.workspaceIdentity?.trim() || context.workspacePath;
  const taskId = context.sessionId ?? null;
  const messages = useVerbatimMessages(workspaceKey, taskId);

  const handleCopy = useCallback(
    async (messageId: string, markdown: string) => {
      try {
        if (platform?.writeClipboardText) {
          await platform.writeClipboardText(markdown);
        } else if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(markdown);
        } else {
          toast("Could not copy message");
          return;
        }
        setCopiedId(messageId);
        toast("Verbatim message copied");
        window.setTimeout(() => {
          setCopiedId((current) => (current === messageId ? null : current));
        }, 1600);
      } catch {
        toast("Could not copy message");
      }
    },
    [platform],
  );

  if (!taskId || messages.length === 0) return null;

  return (
    <div data-v4-timeline-content-column="true" data-v4-verbatim-messages="true" className={className}>
      <div className="flex flex-col gap-3 pt-4">
        {messages.map((item) => (
          <section
            key={item.messageId}
            aria-label={`Verbatim message from ${item.sender}`}
            className="rounded-lg border border-border/80 bg-card/60 px-4 py-3 text-ui-base text-foreground"
          >
            <div className="mb-2 flex items-center justify-between gap-2 text-ui-sm text-foreground-subtle">
              <span>{item.sender} · Verbatim message</span>
              <div className="flex items-center gap-0.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="text-foreground-subtle hover:text-foreground"
                  aria-label="Copy verbatim message"
                  data-testid="verbatim-message-copy"
                  onClick={() => void handleCopy(item.messageId, item.message)}
                >
                  {copiedId === item.messageId ? (
                    <CheckIcon className="size-3.5" />
                  ) : (
                    <CopyIcon className="size-3.5" />
                  )}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="text-foreground-subtle hover:text-foreground"
                  aria-label="Dismiss verbatim message"
                  onClick={() => dismissVerbatimMessage(workspaceKey, taskId, item.messageId)}
                >
                  <XIcon className="size-3.5" />
                </Button>
              </div>
            </div>
            <MessageResponse
              workspacePath={context.workspacePath}
              workspaceHomePath={context.workspaceHomePath}
              workspaceIdentity={context.workspaceIdentity}
              workspaceRemoteSessionId={context.workspaceRemoteSessionId}
              sessionId={taskId}
              theme={context.theme}
              codePreviewSettings={context.codePreviewSettings}
              onOpenFileLink={context.onOpenFileLink}
              onOpenExternalUrl={context.onOpenBrowserUrl}
            >
              {item.message}
            </MessageResponse>
          </section>
        ))}
      </div>
    </div>
  );
}

export const McpBridgeVerbatimMessages = memo(McpBridgeVerbatimMessagesImpl);
