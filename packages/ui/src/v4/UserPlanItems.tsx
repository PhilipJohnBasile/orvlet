// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { useEffect, useRef, useState } from "react";
import { PlusIcon } from "lucide-react";
import { addUserItem, type SharedPlanItem } from "@orvlet/shared/shared-plan";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { userPlanKey, useUserPlanStore } from "@/store/userPlanStore.js";
import { useConversationPlanOpenAddNonce } from "./ConversationPlanCard.js";

export const TID_USER_PLAN_ITEMS = "user-plan-items";

/** User items whose title the agent has started a real step for are promoted: they leave the user list. */
export function dropPromotedUserItems(
  items: readonly SharedPlanItem[],
  agentTitles: readonly string[],
): SharedPlanItem[] {
  const taken = new Set(agentTitles.map((title) => title.trim().toLowerCase()));
  return items.filter((item) => !taken.has(item.title.trim().toLowerCase()));
}

export function userPlanMessage(title: string): string {
  return `Add this to your plan after the current step, then do it next: ${title}`;
}

/**
 * Add action and badged list for the user's own plan items (row 2044). The action reveals the
 * field so the chat composer remains the only dominant input. A new item is stored; it is sent to
 * the agent now only when the agent is idle and no question is pending, otherwise it queues behind
 * the current step.
 */
export function UserPlanItems({
  workspaceKey,
  taskId,
  agentTitles,
  agentIdle,
  questionPending,
  readOnly,
  send,
}: {
  workspaceKey: string;
  taskId: string;
  agentTitles: readonly string[];
  agentIdle: boolean;
  questionPending: boolean;
  readOnly?: boolean;
  send: (text: string) => Promise<boolean>;
}) {
  const key = userPlanKey(workspaceKey, taskId);
  const items = useUserPlanStore((state) => state.byTask[key]) ?? [];
  const setItems = useUserPlanStore((state) => state.set);
  const openAddNonce = useConversationPlanOpenAddNonce();
  const [draft, setDraft] = useState("");
  const [adding, setAdding] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (openAddNonce > 0 && !readOnly) {
      setAdding(true);
    }
  }, [openAddNonce, readOnly]);

  useEffect(() => {
    if (adding) inputRef.current?.focus();
  }, [adding, openAddNonce]);

  useEffect(() => {
    const kept = dropPromotedUserItems(items, agentTitles);
    if (kept.length !== items.length) setItems(key, kept);
  }, [agentTitles, items, key, setItems]);

  const add = () => {
    const result = addUserItem(items, draft, `user-${Date.now().toString(36)}`, { agentIdle, questionPending });
    if (result.plan.length === items.length) return;
    setItems(key, result.plan);
    setDraft("");
    setAdding(false);
    if (result.startNow) void send(userPlanMessage(draft.trim()));
  };

  if (readOnly && items.length === 0) return null;
  return (
    <section className="w-full space-y-1 px-3 py-1" data-testid={TID_USER_PLAN_ITEMS} aria-label="Your plan items">
      <ul className="space-y-0.5">
        {items.map((item) => (
          <li key={item.id} className="flex items-center gap-2 text-ui-base" data-user-plan-item={item.id}>
            <span className="rounded-sm bg-[var(--color-hover)] px-1 text-ui-sm text-[var(--color-foreground-subtle)]">You</span>
            <span className="min-w-0 flex-1 truncate">{item.title}</span>
          </li>
        ))}
      </ul>
      {readOnly ? null : adding ? (
        <form
          className="flex max-w-md items-center gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            add();
          }}
        >
          <Input
            ref={inputRef}
            aria-label="Add a plan item"
            size="sm"
            className="h-6 text-ui-sm"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder="Add to the plan"
          />
          <Button type="submit" variant="ghost" size="xs" className="shrink-0 px-2 text-foreground-subtle" disabled={!draft.trim()}>
            Add
          </Button>
          <Button type="button" variant="ghost" size="xs" className="shrink-0 px-2 text-foreground-subtle" onClick={() => setAdding(false)}>
            Cancel
          </Button>
        </form>
      ) : (
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="gap-1 px-1 text-ui-sm text-foreground-subtle"
            aria-expanded={false}
            onClick={() => setAdding(true)}
          >
            <PlusIcon className="size-3.5" aria-hidden />
            Add a plan item
          </Button>
        </div>
      )}
    </section>
  );
}
