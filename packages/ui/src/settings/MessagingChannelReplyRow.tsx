import type { MessagingChannelsCommand, MessagingChannelView } from "@orvlet/shared";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

/** How a channel's answers reach the chat (specs/messaging-channels.md, "Replies", row 1620). */
export function MessagingChannelReplyRow({
  channel,
  busy,
  run,
}: {
  channel: MessagingChannelView;
  busy: boolean;
  run: (command: MessagingChannelsCommand) => Promise<boolean>;
}) {
  const wechat = channel.platform === "wechat";
  return (
    <SettingsRow
      label="Replies"
      description={wechat ? "WeChat cannot edit a sent message, so a streamed answer is sent once when the task pauses or finishes." : "How an answer reaches the chat."}
      controlLayout="wide"
      control={
        <Select
          value={channel.replyGranularity ?? "stream"}
          disabled={busy}
          onValueChange={(value) => {
            if (value === "stream" || value === "progress" || value === "final") void run({ type: "update", channelId: channel.id, replyGranularity: value });
          }}
        >
          <SelectTrigger size="lg" className="w-full min-w-0 justify-between" aria-label="Replies" data-testid="settings-messaging-channel-reply-granularity">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="stream">{wechat ? "Each message when the task pauses or finishes" : "Stream into one message, edited in place"}</SelectItem>
            <SelectItem value="progress">Each step when it is complete</SelectItem>
            <SelectItem value="final">Only when the task pauses or finishes</SelectItem>
          </SelectContent>
        </Select>
      }
    />
  );
}
