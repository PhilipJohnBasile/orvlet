// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Phase 2c of the clean-pro climb (specs/clean-pro-ui.md): the plan lives in the conversation as one collapsible
// "Plan" card at the top of the timeline instead of a caps row between the header and the messages. Its content is
// the existing plan stepper and "Add a plan item" action, unchanged.
import { createContext, useContext, useState, type ReactNode } from "react";
import { ChevronRightIcon, ListTodoIcon, PlusIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { quietRowChevronClass, quietRowClass, quietRowIconClass } from "@/components/ui/quiet-row.js";
import { userPlanKey, useUserPlanStore } from "@/store/userPlanStore.js";

export const TID_CONVERSATION_PLAN_CARD = "conversation-plan-card";

const ConversationPlanOpenAddContext = createContext(0);

export function useConversationPlanOpenAddNonce(): number {
  return useContext(ConversationPlanOpenAddContext);
}

export function ConversationPlanCard({
  workspaceKey,
  taskId,
  agentItemCount,
  readOnly,
  inlineAction,
  children,
}: {
  workspaceKey: string;
  taskId: string;
  agentItemCount: number;
  readOnly?: boolean;
  /** Compact inline utility rendered beside the plan toggle when no split pane header bar is drawn. */
  inlineAction?: ReactNode;
  children: ReactNode;
}) {
  const userItemCount = useUserPlanStore((state) => state.byTask[userPlanKey(workspaceKey, taskId)]?.length ?? 0);
  const total = agentItemCount + userItemCount;
  const [open, setOpen] = useState(total > 0);
  const [openAddNonce, setOpenAddNonce] = useState(0);
  // A read-only task with no plan has nothing to show or add.
  if (readOnly && total === 0 && !inlineAction) return null;
  // Round 1 (finding 11): no full-width band. The row is one quiet line at the text measure with the chevron
  // next to the label; an empty plan shows only "Add a plan item" (the action stays reachable), no "Plan" band.
  const empty = total === 0 && !open;
  return (
    <section
      data-testid={TID_CONVERSATION_PLAN_CARD}
      data-expanded={String(open)}
      data-empty={String(total === 0)}
      aria-label="Plan"
      className="mx-auto mb-1 w-full px-4 @md/conversation:px-6"
    >
      <div className="flex min-h-10 flex-wrap items-center gap-2">
        {!(readOnly && total === 0) ? (
          <button
            type="button"
            aria-expanded={open}
            data-testid="conversation-plan-card-toggle"
            onClick={() => {
              if (empty) {
                setOpen(true);
                setOpenAddNonce((count) => count + 1);
                return;
              }
              setOpen((value) => !value);
            }}
            className={quietRowClass}
          >
            {empty ? (
              <PlusIcon aria-hidden className={quietRowIconClass} />
            ) : (
              <ListTodoIcon aria-hidden className={quietRowIconClass} />
            )}
            <span>{empty ? "Add a plan item" : "Plan"}</span>
            {empty ? null : (
              <ChevronRightIcon aria-hidden className={cn(quietRowChevronClass, open && "rotate-90")} />
            )}
            {empty ? null : (
              <span className="font-normal tabular-nums">{total === 0 ? "No items yet" : total === 1 ? "1 item" : `${total} items`}</span>
            )}
          </button>
        ) : null}
        {inlineAction}
      </div>
      {/* Both children stay mounted so the stepper keeps its review state while the card is collapsed. */}
      <ConversationPlanOpenAddContext.Provider value={openAddNonce}>
        <div hidden={!open} className="ml-2 border-l border-border pl-4">{children}</div>
      </ConversationPlanOpenAddContext.Provider>
    </section>
  );
}
