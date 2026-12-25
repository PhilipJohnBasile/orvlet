// Enrolled cross-channel handoff actions (specs/messaging-channel-handoff-row1524.md, wave 4):
// lists enrollments/handoffs from state summaries and sends trigger/acknowledge commands.
import { useState } from "react";
import type { MessagingChannelsHandoffState } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import type { RunChannelsCommand } from "@/settings/MessagingChannelCard.js";

export function MessagingHandoffPanel({
  handoff,
  channels = [],
  busy,
  run,
}: {
  handoff: MessagingChannelsHandoffState;
  channels?: ReadonlyArray<{ id: string; name: string; platform: string }>;
  busy: boolean;
  run: RunChannelsCommand;
}) {
  const destinations = handoff.enrollments.filter(
    (enrollment) => enrollment.role === "human-destination" && enrollment.revokedAt === null,
  );
  const awaiting = handoff.handoffs.filter((entry) => entry.status === "awaiting-acknowledgment");
  const [destinationId, setDestinationId] = useState("");
  const [reviewedPackage, setReviewedPackage] = useState("");
  const [ackHandoffId, setAckHandoffId] = useState("");
  const [ackToken, setAckToken] = useState("");
  const [enrollOpen, setEnrollOpen] = useState(false);
  const [enrollChannelId, setEnrollChannelId] = useState(() => channels[0]?.id ?? "");
  const [enrollChatId, setEnrollChatId] = useState("");
  const [enrollSenderId, setEnrollSenderId] = useState("");
  const [enrollTaskId, setEnrollTaskId] = useState("");
  const [enrollWorkspace, setEnrollWorkspace] = useState("");
  const [enrollRole, setEnrollRole] = useState<"participant" | "human-destination">("human-destination");
  const [enrollPermission, setEnrollPermission] = useState<"none" | "reviewed-only">("reviewed-only");

  const destination = destinations.find((enrollment) => enrollment.id === destinationId);
  const ackTarget = awaiting.find((entry) => entry.id === ackHandoffId);

  const enroll = async () => {
    const channelId = enrollChannelId.trim() || channels[0]?.id || "";
    if (!channelId || !enrollChatId.trim() || !enrollSenderId.trim() || !enrollTaskId.trim() || !enrollWorkspace.trim()) return;
    const ok = await run(
      {
        type: "enrollChat",
        channelId,
        chatId: enrollChatId.trim(),
        senderId: enrollSenderId.trim(),
        role: enrollRole,
        taskId: enrollTaskId.trim(),
        workspace: enrollWorkspace.trim(),
        contextPermission: enrollPermission,
      },
      "Chat enrolled in the verified conversation.",
    );
    if (ok) {
      setEnrollChatId("");
      setEnrollSenderId("");
      setEnrollOpen(false);
    }
  };

  const revoke = async (enrollmentId: string) => {
    await run({ type: "revokeEnrollment", enrollmentId }, "Enrollment revoked.");
  };

  const trigger = async () => {
    if (!destination || !reviewedPackage.trim()) return;
    const sent = await run(
      {
        type: "triggerHandoff",
        taskId: destination.taskId,
        workspace: destination.workspace,
        destinationEnrollmentId: destination.id,
        reviewedPackage,
      },
      "Handoff sent. It completes only when the destination acknowledges it.",
    );
    if (sent) setReviewedPackage("");
  };

  const acknowledge = async () => {
    if (!ackTarget || !ackToken.trim()) return;
    const done = await run(
      {
        type: "acknowledgeHandoff",
        handoffId: ackTarget.id,
        enrollmentId: ackTarget.destinationEnrollmentId,
        ackToken: ackToken.trim(),
      },
      "Handoff acknowledged.",
    );
    if (done) setAckToken("");
  };

  return (
    <div className="space-y-3 px-4 py-4" data-testid="settings-messaging-channels-handoff">
      {handoff.enrollments.length === 0 ? (
        <p className="text-ui-sm text-foreground-subtle">No chat is enrolled in a verified conversation yet.</p>
      ) : (
        <ul className="space-y-1.5 text-ui-sm text-foreground" data-testid="settings-messaging-channels-handoff-enrollments">
          {handoff.enrollments.map((enrollment) => (
            <li key={enrollment.id} className="flex flex-wrap items-center justify-between gap-2">
              <span>
                {enrollment.role} · chat {enrollment.chatId} · task {enrollment.taskId} · context {enrollment.contextPermission}
                {enrollment.revokedAt !== null ? " · revoked" : ""}
              </span>
              {enrollment.revokedAt === null ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={busy}
                  data-testid={`settings-messaging-channels-handoff-revoke-${enrollment.id}`}
                  onClick={() => void revoke(enrollment.id)}
                >
                  Revoke
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      <div className="space-y-2 border-t border-border pt-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-ui-sm font-medium text-foreground">Enrolled chats</span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={busy}
            data-testid="settings-messaging-channels-handoff-enroll-toggle"
            onClick={() => setEnrollOpen((open) => !open)}
          >
            {enrollOpen ? "Cancel" : "Enroll chat…"}
          </Button>
        </div>
        {enrollOpen ? (
          <div className="space-y-2 rounded-lg border border-border bg-surface p-3" data-testid="settings-messaging-channels-handoff-enroll-form">
            <div className="grid gap-2 sm:grid-cols-2">
              {channels.length > 0 ? (
                <Select value={enrollChannelId || channels[0]?.id || ""} disabled={busy} onValueChange={setEnrollChannelId}>
                  <SelectTrigger aria-label="Channel for enrollment" data-testid="settings-messaging-channels-handoff-enroll-channel">
                    <SelectValue placeholder="Choose a channel" />
                  </SelectTrigger>
                  <SelectContent>
                    {channels.map((channel) => (
                      <SelectItem key={channel.id} value={channel.id}>
                        {channel.name} ({channel.platform})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <Input
                  aria-label="Channel ID"
                  placeholder="Channel ID"
                  value={enrollChannelId}
                  disabled={busy}
                  data-testid="settings-messaging-channels-handoff-enroll-channel-input"
                  onChange={(event) => setEnrollChannelId(event.target.value)}
                />
              )}
              <Input
                aria-label="Chat ID"
                placeholder="Chat ID"
                value={enrollChatId}
                disabled={busy}
                data-testid="settings-messaging-channels-handoff-enroll-chat"
                onChange={(event) => setEnrollChatId(event.target.value)}
              />
              <Input
                aria-label="Allowlisted sender ID"
                placeholder="Allowlisted sender ID"
                value={enrollSenderId}
                disabled={busy}
                data-testid="settings-messaging-channels-handoff-enroll-sender"
                onChange={(event) => setEnrollSenderId(event.target.value)}
              />
              <Input
                aria-label="Task ID"
                placeholder="Task ID"
                value={enrollTaskId}
                disabled={busy}
                data-testid="settings-messaging-channels-handoff-enroll-task"
                onChange={(event) => setEnrollTaskId(event.target.value)}
              />
              <Input
                aria-label="Workspace path or identity"
                placeholder="Workspace path"
                className="font-mono sm:col-span-2"
                value={enrollWorkspace}
                disabled={busy}
                data-testid="settings-messaging-channels-handoff-enroll-workspace"
                onChange={(event) => setEnrollWorkspace(event.target.value)}
              />
              <Select value={enrollRole} disabled={busy} onValueChange={(value) => setEnrollRole(value as typeof enrollRole)}>
                <SelectTrigger aria-label="Enrollment role" data-testid="settings-messaging-channels-handoff-enroll-role">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="human-destination">Human destination</SelectItem>
                  <SelectItem value="participant">Participant</SelectItem>
                </SelectContent>
              </Select>
              <Select value={enrollPermission} disabled={busy} onValueChange={(value) => setEnrollPermission(value as typeof enrollPermission)}>
                <SelectTrigger aria-label="Context permission" data-testid="settings-messaging-channels-handoff-enroll-permission">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="reviewed-only">Reviewed context only</SelectItem>
                  <SelectItem value="none">No retained context</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <Button
              type="button"
              size="sm"
              disabled={
                busy ||
                !(enrollChannelId.trim() || channels[0]?.id) ||
                !enrollChatId.trim() ||
                !enrollSenderId.trim() ||
                !enrollTaskId.trim() ||
                !enrollWorkspace.trim()
              }
              data-testid="settings-messaging-channels-handoff-enroll-submit"
              onClick={() => void enroll()}
            >
              Enroll chat
            </Button>
          </div>
        ) : null}
      </div>
      {handoff.handoffs.length > 0 ? (
        <ul className="space-y-1 text-ui-sm text-foreground-subtle" data-testid="settings-messaging-channels-handoff-list">
          {handoff.handoffs.map((entry) => (
            <li key={entry.id}>
              Handoff {entry.id}: {entry.status === "acknowledged" ? "acknowledged" : "awaiting acknowledgment"}
            </li>
          ))}
        </ul>
      ) : null}
      <SettingsRow
        label="Hand off to"
        control={
          <Select value={destinationId} disabled={busy || destinations.length === 0} onValueChange={setDestinationId}>
            <SelectTrigger size="lg" className="w-full min-w-0 justify-between" aria-label="Handoff destination" data-testid="settings-messaging-channels-handoff-destination">
              <SelectValue placeholder={destinations.length === 0 ? "No human destination enrolled" : "Choose a destination"} />
            </SelectTrigger>
            <SelectContent>
              {destinations.map((enrollment) => (
                <SelectItem key={enrollment.id} value={enrollment.id}>
                  Chat {enrollment.chatId} (task {enrollment.taskId})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      <Textarea
        aria-label="Reviewed context package"
        placeholder="The reviewed context package to send, exactly as written."
        value={reviewedPackage}
        disabled={busy}
        data-testid="settings-messaging-channels-handoff-package"
        onChange={(event) => setReviewedPackage(event.target.value)}
      />
      <Button disabled={busy || !destination || !reviewedPackage.trim()} data-testid="settings-messaging-channels-handoff-send" onClick={() => void trigger()}>
        Send handoff
      </Button>
      {awaiting.length > 0 ? (
        <div className="space-y-3 border-t border-border pt-3">
          <SettingsRow
            label="Acknowledge handoff"
            control={
              <Select value={ackHandoffId} disabled={busy} onValueChange={setAckHandoffId}>
                <SelectTrigger size="lg" className="w-full min-w-0 justify-between" aria-label="Handoff to acknowledge" data-testid="settings-messaging-channels-handoff-ack-target">
                  <SelectValue placeholder="Choose an awaiting handoff" />
                </SelectTrigger>
                <SelectContent>
                  {awaiting.map((entry) => (
                    <SelectItem key={entry.id} value={entry.id}>
                      Handoff {entry.id}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            }
          />
          <SettingsRow
            label="Acknowledgment code"
            description="The one-time code from the delivered handoff message."
            control={
              <Input
                aria-label="Acknowledgment code"
                value={ackToken}
                disabled={busy}
                data-testid="settings-messaging-channels-handoff-ack-token"
                onChange={(event) => setAckToken(event.target.value)}
              />
            }
          />
          <Button disabled={busy || !ackTarget || !ackToken.trim()} data-testid="settings-messaging-channels-handoff-ack" onClick={() => void acknowledge()}>
            Acknowledge handoff
          </Button>
        </div>
      ) : null}
    </div>
  );
}
