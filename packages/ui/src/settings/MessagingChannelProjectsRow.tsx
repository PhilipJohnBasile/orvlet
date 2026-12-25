import {
  MESSAGING_CHANNELS_MAX_CHAT_WORKSPACES,
  type MessagingChannelsCommand,
  type MessagingChannelView,
  type MessagingChannelWorkspace,
} from "@orvlet/shared";
import { Checkbox } from "@/components/ui/checkbox.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

/**
 * The projects besides the default a chat may choose with /project: the channel's workspace scope
 * (specs/messaging-channels.md, "Project from a chat", row 1620). Keys are workspace keys.
 */
export function MessagingChannelProjectsRow({
  channel,
  workspaces,
  busy,
  run,
}: {
  channel: MessagingChannelView;
  workspaces: readonly { workspace: string; name: string }[];
  busy: boolean;
  run: (command: MessagingChannelsCommand) => Promise<boolean>;
}) {
  const allowed = channel.chatWorkspaces ?? [];
  const defaultKey = channel.defaultWorkspace?.key;
  const others = workspaces.filter((workspace) => workspace.workspace !== defaultKey);
  // Saved projects this window does not have open stay listed so they can be removed.
  const missing = allowed.filter((entry) => entry.key !== defaultKey && !others.some((workspace) => workspace.workspace === entry.key));
  const setAllowed = (next: MessagingChannelWorkspace[]) =>
    void run({ type: "update", channelId: channel.id, chatWorkspaces: next.slice(0, MESSAGING_CHANNELS_MAX_CHAT_WORKSPACES) });
  return (
    <SettingsRow
      label="Projects a chat may choose"
      description="With the default project, these are the only projects a chat can start a task in, with /project. Anything else is refused."
      controlLayout="wide"
      control={
        <div className="space-y-2" data-testid="settings-messaging-channel-chat-projects">
          {others.length === 0 && missing.length === 0 ? (
            <p className="text-ui-base text-foreground-subtle">No other project is open in this window.</p>
          ) : null}
          {others.map((workspace) => {
            const checked = allowed.some((entry) => entry.key === workspace.workspace);
            return (
              <label key={workspace.workspace} className="flex items-start gap-2 text-ui-base">
                <Checkbox
                  aria-label={`Allow ${workspace.name}`}
                  data-testid="settings-messaging-channel-chat-project"
                  data-project={workspace.name}
                  checked={checked}
                  disabled={busy || (!checked && allowed.length >= MESSAGING_CHANNELS_MAX_CHAT_WORKSPACES)}
                  onCheckedChange={(value) =>
                    setAllowed(
                      value === true
                        ? [...allowed, { key: workspace.workspace, label: workspace.name }]
                        : allowed.filter((entry) => entry.key !== workspace.workspace),
                    )
                  }
                  className="mt-0.5"
                />
                <span>{workspace.name}</span>
              </label>
            );
          })}
          {missing.map((entry) => (
            <label key={`missing:${entry.key}`} className="flex items-start gap-2 text-ui-base text-foreground-subtle">
              <Checkbox
                aria-label={`Allow ${entry.label}`}
                checked
                disabled={busy}
                onCheckedChange={() => setAllowed(allowed.filter((candidate) => candidate.key !== entry.key))}
                className="mt-0.5"
              />
              <span>{`${entry.label || entry.key} (not open)`}</span>
            </label>
          ))}
        </div>
      }
    />
  );
}
