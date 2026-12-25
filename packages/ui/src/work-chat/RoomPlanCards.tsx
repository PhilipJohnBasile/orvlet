// The manager bot's pending plans (specs/bot-rooms.md, "Manager bot"): one card per plan with each
// action spelled out; Approve applies it as the owner, Decline applies nothing.
import { useState } from "react";
import type { TeamRoomPlanView, TeamRoomView } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { useRoomPlanAnswer } from "@/work-chat/useRoomManager.js";

export function RoomPlanCards({ room, plans }: { room: TeamRoomView; plans: readonly TeamRoomPlanView[] }) {
  const answer = useRoomPlanAnswer();
  const [busy, setBusy] = useState(false);
  if (!answer || room.archived || plans.length === 0) return null;
  const decide = (messageId: string, approve: boolean) => {
    setBusy(true);
    void answer(room.id, messageId, approve).finally(() => setBusy(false));
  };
  return (
    <>
      {plans.map((plan) => (
        <li key={plan.messageId} className="wc-approval my-2 flex flex-col gap-1.5 rounded-lg border p-3" data-testid="team-room-plan">
          <span className="text-ui-base font-semibold">
            Plan from manager <span className="wc-badge">BOT</span>
          </span>
          <span className="text-ui-sm" style={{ color: "var(--wc-muted)" }}>
            {plan.summary}
          </span>
          {plan.error ? (
            <span className="text-ui-sm text-destructive">{plan.error}</span>
          ) : (
            <ol className="ml-4 list-decimal text-ui-sm">
              {plan.actions.map((action, index) => (
                <li key={index}>{action}</li>
              ))}
            </ol>
          )}
          <span className="flex gap-1.5">
            {plan.error ? null : (
              <Button type="button" size="sm" variant="outline" className="wc-approve-allow" disabled={busy} onClick={() => decide(plan.messageId, true)}>
                Approve plan
              </Button>
            )}
            <Button type="button" size="sm" variant="outline" className="wc-approve-deny" disabled={busy} onClick={() => decide(plan.messageId, false)}>
              {plan.error ? "Dismiss" : "Decline"}
            </Button>
          </span>
        </li>
      ))}
    </>
  );
}
