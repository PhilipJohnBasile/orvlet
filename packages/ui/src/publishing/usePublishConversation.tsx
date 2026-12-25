/**
 * Publish… for the task a session pane shows (specs/publishing.md). Menus, the palette and `/share`
 * dispatch a window request; the pane that owns the rows builds the redacted Markdown and HTML of
 * `specs/conversation-export.md` and opens the Publish dialog.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { IPlatformService } from "@orvlet/shared";
import type { PublishFileInput } from "@orvlet/shared/publishing";
import type { IPublishingService } from "@orvlet/services";
import { buildConversationExport } from "@/lib/conversationExport.js";
import type { ConversationProjectionStore } from "@/v4/conversationProjectionStore.js";
import { PublishDialog } from "./PublishDialog.js";
import { PUBLISH_CONVERSATION_EVENT } from "./publishRequests.js";

function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

export async function buildConversationPublishFiles(
  store: Pick<ConversationProjectionStore, "readAllRowsForExport">,
  title: string,
  now = new Date(),
): Promise<PublishFileInput[]> {
  const rows = await store.readAllRowsForExport();
  if (!rows) throw new Error("The conversation is not ready yet. Try again in a moment.");
  // A publication is a static copy that never updates (specs/conversation-export.md, "Read-only snapshot").
  const options = { title, exportedAt: now, snapshot: true };
  return [
    { path: "conversation.md", dataBase64: toBase64(buildConversationExport(rows, { ...options, format: "markdown" })) },
    { path: "conversation.html", dataBase64: toBase64(buildConversationExport(rows, { ...options, format: "html" })) },
  ];
}

export function usePublishConversation(input: {
  sessionId: string | null;
  store: Pick<ConversationProjectionStore, "readAllRowsForExport"> | null;
  title: string;
  service: IPublishingService | undefined;
  platform: IPlatformService | null;
}): ReactNode {
  const { sessionId, store, title, service, platform } = input;
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!sessionId || typeof window === "undefined") return;
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ taskId?: string }>).detail;
      if (detail?.taskId !== sessionId || event.defaultPrevented) return;
      event.preventDefault();
      setOpen(true);
    };
    window.addEventListener(PUBLISH_CONVERSATION_EVENT, handler);
    return () => window.removeEventListener(PUBLISH_CONVERSATION_EVENT, handler);
  }, [sessionId]);
  const publishTitle = title.trim() || "Conversation";
  const loadFiles = useCallback(async () => {
    if (!store) throw new Error("The conversation is not ready yet.");
    return buildConversationPublishFiles(store, publishTitle);
  }, [publishTitle, store]);
  const subject = useMemo(() => ({ type: "conversation" as const, taskId: sessionId ?? "" }), [sessionId]);
  if (!sessionId || !platform) return null;
  return (
    <PublishDialog
      open={open}
      onOpenChange={setOpen}
      title={publishTitle}
      subject={subject}
      loadFiles={loadFiles}
      service={service}
      platform={platform}
    />
  );
}
