// Approvals answered in the room (specs/bot-rooms.md, slice 1h): a bot's pending tool
// permission during a room turn, shown at the end of the thread the bot works in as a
// "Permission needed" card with the request's own choices (allow once green, refusals red). The
// answer goes to the bot's task unchanged; the room grants nothing itself.
import { useLayoutEffect, useRef, useState } from "react";
import type { TeamRoomApprovalView, TeamRoomView } from "@orvlet/services";
import { Avatar, AvatarFallback } from "@/components/ui/avatar.js";
import { Button } from "@/components/ui/button.js";
import type { AgentProfileMenuItem } from "@/v4/composer/agentProfileMenuItems.js";
import { botAvatarProps, memberAvatarPresentation } from "@/agent-manager/TeamRoomMemberRow.js";

function optionClass(kind: string): string {
  if (kind.startsWith("reject") || kind === "deny") return "wc-approve-deny";
  return kind === "allow_once" ? "wc-approve-allow" : "wc-approve-other";
}

/** The exact command, with a leading `cd … &&` dimmed so the command itself stands out. */
export function commandParts(command: string): { text: string; dim: boolean }[] {
  const match = /^(cd (?:"[^"]*"|'[^']*'|\S+) && )([\s\S]*)$/u.exec(command);
  return match ? [{ text: match[1]!, dim: true }, { text: match[2]!, dim: false }] : [{ text: command, dim: false }];
}

/** Allow-once first, standing allows next, refusals last — the order the owner reads them. */
function optionRank(kind: string): number {
  if (kind === "allow_once") return 0;
  return kind.startsWith("reject") || kind === "deny" ? 2 : 1;
}

export function RoomApprovalCards({
  room,
  approvals,
  profilesById,
  onAnswer,
}: {
  room: TeamRoomView;
  /** The requests to show: those of the open thread, or of the channel. */
  approvals: readonly TeamRoomApprovalView[];
  profilesById: ReadonlyMap<string, AgentProfileMenuItem>;
  onAnswer: (approval: TeamRoomApprovalView, optionId: string) => Promise<void>;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  if (room.archived) return null;
  return (
    <>
      {approvals.map((approval) => {
        const member = room.members.find((candidate) => candidate.profileId === approval.profileId);
        const presentation = member ? memberAvatarPresentation(member, profilesById) : null;
        const key = `${approval.taskId}:${approval.requestId}`;
        return (
          <li
            key={key}
            className="wc-approval my-2 flex min-w-0 gap-2 rounded-lg border p-3"
            data-testid="team-room-approval"
          >
            <Avatar size="sm">
              <AvatarFallback {...(presentation ? botAvatarProps(presentation) : {})}>
                {presentation ? presentation.glyph : approval.botName.slice(0, 2).toUpperCase()}
              </AvatarFallback>
            </Avatar>
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <span className="flex items-baseline gap-1.5">
                <span className="wc-name text-ui-base font-medium">{approval.botName}</span>
                <span className="wc-badge">BOT</span>
              </span>
              <span className="text-ui-base font-semibold">
                Permission needed
                <span className="font-normal" style={{ color: "var(--wc-muted)" }}>
                  {" "}
                  · {approval.tool}
                  {approval.riskLevel === "high" || approval.riskLevel === "critical" ? ` · ${approval.riskLevel} risk` : ""}
                </span>
              </span>
              {approval.reason && approval.reason !== approval.tool ? (
                <span className="text-ui-sm" style={{ color: "var(--wc-muted)" }}>
                  {approval.reason}
                </span>
              ) : null}
              {approval.inputPreview ? (
                <pre className="wc-approval-command max-h-32 overflow-auto rounded-md px-2 py-1.5 font-mono text-ui-sm break-all whitespace-pre-wrap">
                  {commandParts(approval.inputPreview).map((part, index) => (
                    <span key={index} className={part.dim ? "wc-approval-cd" : undefined}>
                      {part.text}
                    </span>
                  ))}
                </pre>
              ) : null}
              <div className="flex flex-wrap gap-1.5">
                {[...approval.options].sort((a, b) => optionRank(a.kind) - optionRank(b.kind)).map((option) => (
                  <Button
                    key={option.optionId}
                    type="button"
                    size="sm"
                    variant="outline"
                    className={optionClass(option.kind)}
                    disabled={busy !== null}
                    data-testid="team-room-approval-option"
                    onClick={() => {
                      setBusy(key);
                      void onAnswer(approval, option.optionId).finally(() => {
                        if (mounted.current) setBusy(null);
                      });
                    }}
                  >
                    {option.name}
                  </Button>
                ))}
              </div>
            </div>
          </li>
        );
      })}
    </>
  );
}
