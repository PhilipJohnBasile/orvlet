import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type Modifier,
} from "@dnd-kit/core";
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { memo, useCallback, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import {
  TID_V4_QUEUE,
  TID_V4_QUEUE_ITEM,
  TID_V4_QUEUE_ITEM_DELETE,
  TID_V4_QUEUE_ITEM_EDIT,
  TID_V4_QUEUE_ITEM_SEND_NOW,
  TID_V4_QUEUE_PAUSED_BANNER,
  TID_V4_QUEUE_RESUME,
  testId,
} from "@orvlet/shared";
import type { QueueState } from "@orvlet/shared/orvlet-protocol-v4";
import { ArrowUpFromLine, GripVertical, PaperclipIcon, PencilIcon, Trash2Icon } from "lucide-react";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import {
  deriveQueueItemLockState,
  QueueRowLockBadge,
  QueueRowUnlockButton,
  readQueueItemEditLock,
  type QueueItemEditLock,
} from "@/composer-edit-mode/index.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

interface ConversationQueuePanelProps {
  queue: QueueState;
  /** Removes the queue item (deleteQueueItem command). */
  onDeleteItem?: (queueItemId: string) => void;
  /** Enters bottom-composer edit mode or returns the queue item for editing. */
  onEditItem?: (queueItemId: string) => Promise<void> | void;
  /** Waiting on the lock/delete ACK; locks only the pending row. */
  pendingEditQueueItemId?: string | null;
  /** Queue item currently being edited in the bottom composer's isolated editScope. */
  editingQueueItemId?: string | null;
  /** Local tab editor identity used to distinguish self vs. remote edit locks. */
  editorId?: string;
  /** Optional authoritative editLock map keyed by queueItemId. */
  editLocks?: Readonly<Record<string, QueueItemEditLock | undefined>>;
  /** Releases an orphaned or remote edit lock on the row. */
  onReleaseEditLock?: (queueItemId: string) => void;
  /** Focuses the bottom composer when clicking the actively edited queue row. */
  onFocusActiveEdit?: () => void;
  /** Send the queue list immediately (sendQueuedNow command: stop the current item and consume this one). */
  onSendNow?: (queueItemId: string) => void;
  /**
   * The effective Send now mode (settings `orvletSendNowMode`, default interrupt). It only names the row
   * action: "Send now" stops the current turn, "Steer" (join) adds a queued message to the running turn.
   */
  sendNowMode?: "interrupt" | "join";
  /** Reorder item (reorderQueueItem: move to that position; null = end of the queue). */
  onMoveItem?: (queueItemId: string, beforeQueueItemId: string | null) => void;
  /** Drain resumption: CLI setAutoDrain(true) consumes immediately when idle, only arms when busy. */
  onResume?: () => Promise<void> | void;
  /** The session's current model; a queued item that will run with a different model shows its name. */
  currentModel?: { providerId?: string; modelId?: string };
}

type QueueItem = QueueState["items"][number];

interface V4QueueReorderAnchor {
  beforeQueueItemId: string | null;
  queueItemId: string;
}

export function resolveV4QueueReorderAnchor(
  items: readonly QueueItem[],
  activeQueueItemId: string,
  overQueueItemId: string,
): V4QueueReorderAnchor | null {
  if (activeQueueItemId === overQueueItemId) return null;
  const fromIndex = items.findIndex((item) => item.queueItemId === activeQueueItemId);
  const overIndex = items.findIndex((item) => item.queueItemId === overQueueItemId);
  if (fromIndex < 0 || overIndex < 0) return null;
  if (fromIndex < overIndex) {
    const remaining = items.filter((item) => item.queueItemId !== activeQueueItemId);
    const overIndexAfter = remaining.findIndex((item) => item.queueItemId === overQueueItemId);
    return { beforeQueueItemId: remaining[overIndexAfter + 1]?.queueItemId ?? null, queueItemId: activeQueueItemId };
  }
  return { beforeQueueItemId: overQueueItemId, queueItemId: activeQueueItemId };
}

const restrictQueueDragToPanel: Modifier = ({ transform, draggingNodeRect, activeNodeRect, containerNodeRect, windowRect }) => {
  const nodeRect = draggingNodeRect ?? activeNodeRect;
  const boundaryRect = containerNodeRect ?? windowRect;
  if (!nodeRect || !boundaryRect) return { ...transform, x: 0 };
  const minY = boundaryRect.top - nodeRect.top;
  const maxY = boundaryRect.bottom - nodeRect.bottom;
  return { ...transform, x: 0, y: Math.min(Math.max(transform.y, minY), maxY) };
};

interface QueueRowProps {
  item: QueueItem;
  index: number;
  intl: ReturnType<typeof useOrvletIntl>["intl"];
  sortable: boolean;
  onDeleteItem?: (queueItemId: string) => void;
  onEditItem?: (queueItemId: string) => Promise<void> | void;
  editPending: boolean;
  isEditing: boolean;
  lockOwner: "none" | "self" | "other";
  editLocked: boolean;
  onReleaseEditLock?: (queueItemId: string) => void;
  onFocusActiveEdit?: () => void;
  onSendNow?: (queueItemId: string) => void;
  sendNowMode: "interrupt" | "join";
  currentModel?: { providerId?: string; modelId?: string };
}

/**
 * The trailing chips of a queue row: how many attachments it carries, the model it will run with when that
 * differs from the session's current model, and whether it runs in Plan mode. `/compact` rows carry none.
 */
export function resolveQueueRowChips(
  item: Pick<QueueItem, "kind" | "attachments" | "modelSelection" | "planEnabled">,
  currentModel?: { providerId?: string; modelId?: string },
): { attachmentCount: number; differingModelId?: string; plan: boolean } {
  if (item.kind === "compact") return { attachmentCount: 0, plan: false };
  const selection = item.modelSelection;
  const current = currentModel?.modelId !== undefined ? currentModel : undefined;
  const differs = selection && current && (selection.modelId !== current.modelId || (current.providerId !== undefined && selection.providerId !== current.providerId));
  const base = { attachmentCount: item.attachments?.length ?? 0, plan: item.planEnabled === true };
  return differs && selection ? { ...base, differingModelId: selection.modelId } : base;
}

const queueChipClass = "inline-flex max-w-32 shrink-0 items-center gap-1 truncate rounded-md border border-border/70 px-1.5 text-ui-xs text-foreground-subtle";
function QueueChip({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return <span data-testid={`queue-item-chip-${id}`} title={title} className={queueChipClass}>{children}</span>;
}

/** The row action's label and tooltip ids for an item under the effective Send now mode. */
export function resolveQueueRowSendNowLabel(
  kind: QueueItem["kind"],
  sendNowMode: "interrupt" | "join",
): { labelId: string; tooltipId: string } {
  if (kind === "compact") return { labelId: "chat.queue.runNow", tooltipId: "chat.queue.runNow.tooltip" };
  // Join applies to ordinary messages only; a queued /goal still interrupts (specs/queued-prompts.md).
  if (sendNowMode === "join" && kind === "sendText") {
    return { labelId: "chat.queue.steer", tooltipId: "chat.queue.steer.tooltip" };
  }
  return { labelId: "chat.queue.sendNow", tooltipId: "chat.queue.sendNow.tooltip" };
}

const QueueRow = memo(function QueueRow({
  item,
  index,
  intl,
  sortable,
  onDeleteItem,
  onEditItem,
  onSendNow,
  sendNowMode,
  editPending,
  isEditing,
  lockOwner,
  editLocked,
  onReleaseEditLock,
  onFocusActiveEdit,
  currentModel,
}: QueueRowProps) {
  const chips = resolveQueueRowChips(item, currentModel);
  const attachmentsOnly = item.kind !== "compact" && item.text.trim() === "" && chips.attachmentCount > 0;
  const rowLocked = item.dispatch.state !== "queued" || editPending || editLocked || isEditing;
  const isCompact = item.kind === "compact";
  const showUnlock = editLocked && !isEditing && Boolean(onReleaseEditLock);
  const sendNowLabel = resolveQueueRowSendNowLabel(item.kind, sendNowMode);
  const { attributes, isDragging, listeners, setActivatorNodeRef, setNodeRef, transform, transition } = useSortable({
    disabled: !sortable || rowLocked,
    id: item.queueItemId,
  });

  const style = useMemo<CSSProperties>(
    () => ({
      transform: CSS.Transform.toString(transform ? { ...transform, scaleX: 1, scaleY: 1 } : null),
      transition,
      zIndex: isDragging ? 10 : undefined,
    }),
    [isDragging, transition, transform],
  );
  return (
    <li
      ref={setNodeRef}
      data-testid={testId(TID_V4_QUEUE_ITEM, item.queueItemId)}
      data-queue-item-id={item.queueItemId}
      data-index={index}
      data-kind={item.kind}
      data-dispatch-state={item.dispatch.state}
      data-edit-pending={editPending ? "true" : "false"}
      data-editing={isEditing ? "true" : "false"}
      data-edit-locked={editLocked ? "true" : "false"}
      data-edit-lock-owner={lockOwner}
      className={cn(
        "relative flex items-center gap-2 rounded-xl px-1.5 py-1 pr-1 transition-colors hover:bg-hover/30",
        isDragging ? "bg-hover/40 shadow-sm" : null,
        isEditing ? "bg-selected" : null,
        editPending || (editLocked && !isEditing) ? "opacity-60" : null,
      )}
      style={style}
      onClick={isEditing && onFocusActiveEdit ? onFocusActiveEdit : undefined}
    >
      <ControlHintTooltip title={intl.formatMessage({ id: "chat.queue.drag" })}>
        <Button
          ref={setActivatorNodeRef}
          type="button"
          variant="ghost"
          size="icon-md"
          data-v4-queue-drag-handle="true"
          data-queue-item-id={item.queueItemId}
          aria-label={intl.formatMessage({ id: "chat.queue.drag" })}
          className="shrink-0 cursor-grab touch-none text-foreground-subtlest active:cursor-grabbing"
          disabled={rowLocked}
          {...attributes}
          {...listeners}
        >
          <GripVertical className="size-4" />
        </Button>
      </ControlHintTooltip>
      <span
        className={cn("flex min-w-0 flex-1 items-center gap-2 truncate text-ui-base text-foreground", isCompact ? "font-mono" : null)}
        title={item.text}
      >
        <span className={cn("truncate", attachmentsOnly ? "text-foreground-subtle" : null)}>
          {isCompact ? "/compact" : attachmentsOnly ? intl.formatMessage({ id: "chat.queue.attachmentsOnly" }) : item.text}
        </span>
        <QueueRowLockBadge queueItemId={item.queueItemId} isEditing={isEditing} editLocked={editLocked} lockOwner={lockOwner} />
      </span>
      {chips.attachmentCount > 0 ? (
        <QueueChip id="attachments" title={intl.formatMessage({ id: "chat.queue.chip.attachments" }, { count: chips.attachmentCount })}>
          <PaperclipIcon className="size-3 shrink-0" aria-hidden="true" />
          {chips.attachmentCount}
        </QueueChip>
      ) : null}
      {chips.differingModelId ? (
        <QueueChip id="model" title={intl.formatMessage({ id: "chat.queue.chip.model" }, { model: chips.differingModelId })}>
          <span className="truncate">{chips.differingModelId}</span>
        </QueueChip>
      ) : null}
      {chips.plan ? (
        <QueueChip id="plan" title={intl.formatMessage({ id: "chat.queue.chip.plan.title" })}>
          {intl.formatMessage({ id: "chat.queue.chip.plan" })}
        </QueueChip>
      ) : null}
      {showUnlock && onReleaseEditLock ? (
        <QueueRowUnlockButton queueItemId={item.queueItemId} onUnlock={onReleaseEditLock} />
      ) : null}
      {onSendNow ? (
        <ControlHintTooltip title={intl.formatMessage({ id: sendNowLabel.tooltipId })}>
          <Button
            type="button"
            variant="secondary"
            size="default"
            data-icon="inline-start"
            data-testid={testId(TID_V4_QUEUE_ITEM_SEND_NOW, item.queueItemId)}
            data-queue-item-id={item.queueItemId}
            data-send-now-mode={sendNowLabel.labelId === "chat.queue.steer" ? "join" : "interrupt"}
            aria-description={intl.formatMessage({ id: sendNowLabel.tooltipId })}
            disabled={rowLocked}
            onClick={() => onSendNow(item.queueItemId)}
          >
            <ArrowUpFromLine className="size-3.5" />
            {intl.formatMessage({ id: sendNowLabel.labelId })}
          </Button>
        </ControlHintTooltip>
      ) : null}
      {onEditItem && !isCompact ? (
        <ControlHintTooltip title={intl.formatMessage({ id: "chat.queue.edit" })}>
          <Button
            type="button"
            variant="ghost"
            size="icon-md"
            data-testid={testId(TID_V4_QUEUE_ITEM_EDIT, item.queueItemId)}
            data-queue-item-id={item.queueItemId}
            aria-label={intl.formatMessage({ id: "chat.queue.edit" })}
            disabled={rowLocked}
            onClick={() => void onEditItem(item.queueItemId)}
          >
            <PencilIcon className="size-4" />
          </Button>
        </ControlHintTooltip>
      ) : null}
      {onDeleteItem ? (
        <ControlHintTooltip title={intl.formatMessage({ id: "chat.queue.remove" })}>
          <Button
            type="button"
            variant="ghost"
            size="icon-md"
            data-testid={testId(TID_V4_QUEUE_ITEM_DELETE, item.queueItemId)}
            data-queue-item-id={item.queueItemId}
            aria-label={intl.formatMessage({ id: "chat.queue.remove" })}
            disabled={rowLocked}
            onClick={() => onDeleteItem(item.queueItemId)}
          >
            <Trash2Icon className="size-4" />
          </Button>
        </ControlHintTooltip>
      ) : null}
    </li>
  );
});

/**
 * Truncated queue panel: renders projection.queue.items + the delete entry.
 * Queue operation turns (the sendText row) are CLI project authority (not renderer-local).
 */
function ConversationQueuePanelImpl({
  queue,
  onDeleteItem,
  onEditItem,
  pendingEditQueueItemId = null,
  editingQueueItemId = null,
  editorId = "",
  editLocks,
  onReleaseEditLock,
  onFocusActiveEdit,
  onSendNow,
  sendNowMode = "interrupt",
  onMoveItem,
  onResume,
  currentModel,
}: ConversationQueuePanelProps) {
  const { intl } = useOrvletIntl();
  const [resumePending, setResumePending] = useState(false);
  // Pointer drag plus keyboard reorder: focus a drag handle, Space or Enter to pick up, arrows to move,
  // Space or Enter to drop, Escape to cancel.
  const pointerSensor = useSensor(PointerSensor, { activationConstraint: { distance: 6 } });
  const sensors = useSensors(pointerSensor, useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const itemIds = useMemo(() => queue.items.map((item) => item.queueItemId), [queue.items]);
  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      const overId = event.over?.id;
      if (!overId) return;
      const anchor = resolveV4QueueReorderAnchor(queue.items, String(event.active.id), String(overId));
      if (anchor) onMoveItem?.(anchor.queueItemId, anchor.beforeQueueItemId);
    },
    [onMoveItem, queue.items],
  );
  const handleResume = useCallback(async () => {
    if (!onResume || resumePending) return;
    setResumePending(true);
    try {
      await Promise.resolve(onResume());
    } finally {
      setResumePending(false);
    }
  }, [onResume, resumePending]);

  if (queue.items.length === 0) return null;
  return (
    <div
      data-testid={TID_V4_QUEUE}
      data-queue-count={queue.items.length}
      data-queue-auto-drain={queue.autoDrain ? "true" : "false"}
      className={cn("relative z-0 w-full overflow-hidden rounded-t-2xl border border-border bg-card p-1 backdrop-blur-md", "-mb-7 pb-7")}
    >
      {!queue.autoDrain ? (
        <div
          data-testid={TID_V4_QUEUE_PAUSED_BANNER}
          className="mb-1 flex min-h-10 items-center gap-3 rounded-xl border border-border/70 bg-surface-raised px-3 py-2 text-ui-base text-foreground"
        >
          <span className="min-w-0 flex-1">
            {intl.formatMessage({
              id: queue.pauseReason === "stopped" ? "chat.queue.paused.stopped" : queue.pauseReason === "error" ? "chat.queue.paused.error" : "chat.queue.paused.generic",
            })}
          </span>
          {onResume ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid={TID_V4_QUEUE_RESUME}
              aria-label={intl.formatMessage({ id: "chat.queue.resume.description" })}
              disabled={resumePending}
              className="shrink-0 text-foreground-subtle hover:text-foreground"
              onClick={() => void handleResume()}
            >
              {intl.formatMessage({ id: "chat.queue.resume" })}
            </Button>
          ) : null}
        </div>
      ) : null}
      <DndContext sensors={sensors} collisionDetection={closestCenter} modifiers={[restrictQueueDragToPanel]} onDragEnd={handleDragEnd}>
        <SortableContext items={itemIds} strategy={verticalListSortingStrategy}>
          <ul data-testid="v4-queue-list" className="max-h-60 space-y-0.5 overflow-y-auto">
            {queue.items.map((item, index) => {
              const lock = readQueueItemEditLock(item, editLocks);
              const lockState = deriveQueueItemLockState({
                lock,
                localEditorId: editorId,
                pendingAction: pendingEditQueueItemId === item.queueItemId ? "acquiring" : null,
              });
              return (
                <QueueRow
                  key={item.queueItemId}
                  item={item}
                  index={index}
                  intl={intl}
                  sortable={Boolean(onMoveItem)}
                  onDeleteItem={onDeleteItem}
                  onEditItem={onEditItem}
                  onSendNow={onSendNow}
                  sendNowMode={sendNowMode}
                  editPending={pendingEditQueueItemId === item.queueItemId}
                  isEditing={editingQueueItemId === item.queueItemId}
                  lockOwner={lockState.owner}
                  editLocked={Boolean(lock)}
                  onReleaseEditLock={onReleaseEditLock}
                  onFocusActiveEdit={onFocusActiveEdit}
                  currentModel={currentModel}
                />
              );
            })}
          </ul>
        </SortableContext>
      </DndContext>
    </div>
  );
}

export const ConversationQueuePanel = memo(ConversationQueuePanelImpl);
