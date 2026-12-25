// The conversation shown in the Quick Entry panel (specs/desktop-windows.md, section 3): the question,
// then the task's bounded projection that Main relays from the owning main window. Pure presentation;
// approvals and questions are never answered here (Open in Orvlet).
import { useEffect, useRef } from "react";
import { ExternalLinkIcon, Loader2Icon, PlusIcon } from "lucide-react";
import type { QuickEntryConversationView, RemoteConversationItem } from "@orvlet/shared";
import { MessageResponse } from "@/components/ai-elements/message.js";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

type Status = "starting" | "running" | "approval" | "question" | "done" | "failed" | "stopped";

/** The status line of a panel conversation. Pure. */
export function quickEntryConversationStatus(view: QuickEntryConversationView): Status {
  if (!view.taskId || !view.detail) return "starting";
  return view.detail.status;
}

function Item({ item }: { item: RemoteConversationItem }) {
  if (item.kind === "user") {
    return (
      <div className="ml-auto max-w-[85%] whitespace-pre-wrap rounded-lg bg-surface px-3 py-1.5 text-ui-base text-foreground" data-testid="quick-entry-user">
        {item.text}
      </div>
    );
  }
  if (item.kind === "assistant") {
    // A Markdown answer, rendered with the transcript's own renderer (row 2451); the caret marks a
    // reply that is still streaming.
    return (
      <div className="max-w-full text-ui-base text-foreground" data-testid="quick-entry-assistant">
        <MessageResponse streaming={item.streaming === true}>{item.text}</MessageResponse>
        {item.streaming ? <span className="ml-0.5 animate-pulse text-foreground-subtle">▍</span> : null}
      </div>
    );
  }
  return (
    <p className="truncate text-ui-sm text-foreground-subtle" data-testid="quick-entry-tool" title={item.subject}>
      {item.tool}
      {item.subject ? ` · ${item.subject}` : ""}
      {item.status === "running" || item.status === "waiting" ? "…" : item.status === "failed" ? " (failed)" : ""}
    </p>
  );
}

export function QuickEntryConversation({
  view,
  onOpen,
  onNewChat,
}: {
  view: QuickEntryConversationView;
  onOpen: () => void;
  onNewChat: () => void;
}) {
  const { intl } = useOrvletIntl();
  const endRef = useRef<HTMLDivElement | null>(null);
  const status = quickEntryConversationStatus(view);
  const items = view.detail?.items ?? [];
  const lastKey = items.length > 0 ? `${items.at(-1)!.id}:${items.at(-1)!.kind === "assistant" ? (items.at(-1) as { text: string }).text.length : 0}` : "";
  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: "end" });
  }, [lastKey, status]);
  const working = status === "starting" || status === "running";
  return (
    <section
      className="flex min-h-0 flex-1 flex-col border-b border-border"
      aria-label={intl.formatMessage({ id: "quickEntry.conversationLabel" })}
      data-testid="quick-entry-conversation"
    >
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-4 py-3" aria-live="polite">
        {view.detail?.olderItemsOmitted ? (
          <p className="text-ui-xs text-foreground-subtle">{intl.formatMessage({ id: "quickEntry.olderOmitted" })}</p>
        ) : null}
        {/* Until the task's projection arrives, the question itself. */}
        {items.length === 0 ? (
          <p className="ml-auto max-w-[85%] whitespace-pre-wrap rounded-lg bg-surface px-3 py-1.5 text-ui-base text-foreground" data-testid="quick-entry-user">
            {view.question}
          </p>
        ) : (
          items.map((item) => <Item key={`${item.kind}:${item.id}`} item={item} />)
        )}
        <div ref={endRef} />
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2 px-4 py-1.5 text-ui-sm text-foreground-subtle">
        <span className="mr-auto inline-flex min-w-0 items-center gap-1.5" data-testid="quick-entry-status" role="status">
          {working ? <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" /> : null}
          {view.error ??
            (view.sending ? intl.formatMessage({ id: "quickEntry.sending" }) : intl.formatMessage({ id: `quickEntry.status.${status}` }))}
        </span>
        {view.notice ? (
          <span className="w-full text-foreground" role="alert" data-testid="quick-entry-notice">
            {view.notice}
          </span>
        ) : null}
        {view.taskId && !view.error ? (
          <Button type="button" size="sm" variant="ghost" onClick={onOpen} data-testid="quick-entry-open">
            <ExternalLinkIcon aria-hidden="true" />
            {intl.formatMessage({ id: "quickEntry.openInOrvlet" })}
          </Button>
        ) : null}
        <Button type="button" size="sm" variant="ghost" onClick={onNewChat} data-testid="quick-entry-new-chat">
          <PlusIcon aria-hidden="true" />
          {intl.formatMessage({ id: "quickEntry.newChat" })}
        </Button>
      </div>
    </section>
  );
}
