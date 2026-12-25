import { useEffect, useState } from "react";
import {
  MESSAGING_PLATFORM_LABELS,
  MESSAGING_PLATFORMS,
  messagingPlatformNeedsAppToken,
  messagingPlatformUsesLogin,
  type MessagingChannelsState,
  type MessagingPlatform,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { MessagingChannelCard, type RunChannelsCommand } from "@/settings/MessagingChannelCard.js";
import { MessagingHandoffPanel } from "@/settings/MessagingHandoffPanel.row1524.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { useAgentManagerData, useAgentManagerProjects } from "@/agent-manager/useAgentManagerData.js";

const TOKEN_HELP: Record<MessagingPlatform, string> = {
  telegram: "The bot token BotFather gave you (digits, a colon, then letters).",
  slack: "The bot token (xoxb-…) and the app-level token (xapp-…, scope connections:write) of your Slack app with Socket Mode on.",
  discord: "The bot token from your application's Bot page in the Discord Developer Portal.",
  teams:
    "The client secret of your Azure Bot and its Microsoft App ID. Teams delivers messages to http://127.0.0.1:3978/api/messages on this Mac; point your bot's HTTPS messaging endpoint there with a tunnel or proxy you run.",
  wechat: "No token to paste. Save the channel, then choose Log in with WeChat and scan the code with WeChat on your phone.",
  feishu:
    "The App Secret and App ID of a self-built Feishu app with the bot enabled and im.message.receive_v1 delivered through the long connection.",
};

const BOT_TOKEN_LABEL: Record<MessagingPlatform, string> = {
  telegram: "Bot token",
  slack: "Bot token (xoxb-…)",
  discord: "Bot token",
  teams: "Client secret",
  wechat: "",
  feishu: "App Secret",
};
const APP_TOKEN_LABEL: Record<MessagingPlatform, string> = {
  telegram: "",
  slack: "App-level token (xapp-…)",
  discord: "",
  teams: "Microsoft App ID (or App ID/tenant ID)",
  wechat: "",
  feishu: "App ID (cli_…)",
};

/**
 * Settings → Messaging channels (specs/messaging-channels.md): the user's own Telegram, Slack or
 * Discord bot. Off by default; tokens go to Main once and are never shown again.
 */
export function MessagingChannelsSection() {
  const platform = useOptionalPlatform();
  const [state, setState] = useState<MessagingChannelsState | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!platform?.getMessagingChannelsState) return;
    let disposed = false;
    void platform
      .getMessagingChannelsState()
      .then((next) => {
        if (!disposed) setState(next);
      })
      .catch((error: unknown) => logger.warn("[messaging-channels] state read failed", error));
    const dispose = platform.onMessagingChannelsStateChanged?.((next) => setState(next));
    return () => {
      disposed = true;
      dispose?.();
    };
  }, [platform]);

  if (!platform?.getMessagingChannelsState || !platform.runMessagingChannelsCommand) {
    return (
      <p className="text-ui-base text-foreground-subtle" data-testid="settings-messaging-channels-unsupported">
        Messaging channels are available in the Orvlet desktop app.
      </p>
    );
  }
  if (!state) return <p className="text-ui-base text-foreground-subtle">Loading…</p>;
  const runCommand = platform.runMessagingChannelsCommand;

  const run: RunChannelsCommand = async (command, success) => {
    setBusy(true);
    try {
      const result = await runCommand(command);
      setState(result.state);
      if (!result.ok) {
        toast(result.message, { variant: "warning" });
        return false;
      }
      const message = result.message ?? success;
      if (message) toast(message);
      return true;
    } catch (error) {
      logger.warn("[messaging-channels] command failed", { type: command.type, error });
      toast("Orvlet could not change the messaging channels.", { variant: "warning" });
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-8" data-testid="settings-messaging-channels">
      <SettingsSubsection
        title="Add a channel"
        description="Talk to Orvlet through your own Telegram, Slack, Discord, Microsoft Teams, WeChat or Feishu bot. Only people you allow can use it, in direct messages (and on Feishu in groups and topics, when they @-mention the bot). A message starts a task in the project you choose, or continues the task linked to that chat, and the answer appears in the chat. Tasks from a chat run in Ask before changes; a chat can choose only the models and plan mode you allow here. Orvlet connects to the platform only while it runs and the channel is on. Only a Teams channel listens, on this Mac's loopback address, for the forwarder you run."
      >
        {state.problem ? (
          <p className="px-4 py-3 text-ui-base text-foreground-subtle" role="status" data-testid="settings-messaging-channels-problem">
            {state.problem}
          </p>
        ) : null}
        <AddChannelForm busy={busy} run={run} />
      </SettingsSubsection>
      {state.channels.map((channel) => (
        <MessagingChannelCard key={channel.id} channel={channel} busy={busy} run={run} />
      ))}
      {state.channels.length > 0 ? (
        <SettingsSubsection
          title="Continue a task in a chat"
          description="Choose an open task and create a one-time code. Send /link and the code to your bot from an allowed chat within 10 minutes; that chat then continues the same task, with the same context, in Ask before changes."
        >
          <ContextLinkForm />
        </SettingsSubsection>
      ) : null}
      {state.handoff ? (
        <SettingsSubsection
          title="Hand a task to a person"
          description="Send a reviewed context package to an enrolled human destination chat. The handoff completes only when that destination acknowledges it with the one-time code in the delivered message; until then it stays awaiting, never completed."
        >
          <MessagingHandoffPanel
            handoff={state.handoff}
            channels={state.channels}
            busy={busy}
            run={run}
          />
        </SettingsSubsection>
      ) : null}
    </div>
  );
}

function AddChannelForm({ busy, run }: { busy: boolean; run: RunChannelsCommand }) {
  const [open, setOpen] = useState(false);
  const [platform, setPlatform] = useState<MessagingPlatform>("telegram");
  const [name, setName] = useState("");
  const [botToken, setBotToken] = useState("");
  const [appToken, setAppToken] = useState("");

  if (!open) {
    return (
      <SettingsRow
        label="Add a channel"
        description="You need a bot you created yourself. The channel is saved turned off."
        control={
          <Button variant="outline" disabled={busy} data-testid="settings-messaging-channels-add" onClick={() => setOpen(true)}>
            Add a channel
          </Button>
        }
      />
    );
  }

  const usesLogin = messagingPlatformUsesLogin(platform);
  const submit = async () => {
    const saved = await run(
      {
        type: "add",
        platform,
        name: name.trim() || `${MESSAGING_PLATFORM_LABELS[platform]} bot`,
        ...(usesLogin ? {} : { botToken: botToken.trim() }),
        ...(messagingPlatformNeedsAppToken(platform) ? { appToken: appToken.trim() } : {}),
      },
      usesLogin ? "Channel saved. Log in with WeChat on its card." : "Channel saved. Turn it on when you are ready.",
    );
    // The token fields are cleared either way; a saved token is never shown again.
    setBotToken("");
    setAppToken("");
    if (saved) {
      setName("");
      setOpen(false);
    }
  };

  return (
    <div className="space-y-3 px-4 py-4" data-testid="settings-messaging-channels-add-form">
      <SettingsRow
        label="Platform"
        control={
          <Select value={platform} disabled={busy} onValueChange={(value) => setPlatform(value as MessagingPlatform)}>
            <SelectTrigger size="lg" className="w-full min-w-0 justify-between" aria-label="Platform" data-testid="settings-messaging-channels-platform">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {MESSAGING_PLATFORMS.map((value) => (
                <SelectItem key={value} value={value}>
                  {MESSAGING_PLATFORM_LABELS[value]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      <SettingsRow
        label="Name"
        control={
          <Input aria-label="Channel name" value={name} maxLength={60} disabled={busy} data-testid="settings-messaging-channels-name" onChange={(event) => setName(event.target.value)} />
        }
      />
      {usesLogin ? (
        <p className="px-4 text-ui-base text-foreground-subtle" data-testid="settings-messaging-channels-login-help">
          {TOKEN_HELP[platform]}
        </p>
      ) : (
      <SettingsRow
        label={BOT_TOKEN_LABEL[platform]}
        description={TOKEN_HELP[platform]}
        control={
          <Input
            type="password"
            autoComplete="off"
            aria-label="Bot token"
            value={botToken}
            disabled={busy}
            data-testid="settings-messaging-channels-token"
            onChange={(event) => setBotToken(event.target.value)}
          />
        }
      />
      )}
      {messagingPlatformNeedsAppToken(platform) ? (
        <SettingsRow
          label={APP_TOKEN_LABEL[platform]}
          control={
            <Input
              type="password"
              autoComplete="off"
              aria-label={platform === "teams" ? "Microsoft App ID" : platform === "feishu" ? "App ID" : "App-level token"}
              value={appToken}
              disabled={busy}
              data-testid="settings-messaging-channels-app-token"
              onChange={(event) => setAppToken(event.target.value)}
            />
          }
        />
      ) : null}
      <p className="text-ui-sm text-foreground-subtle">
        Tokens are kept in this Mac's keychain and are never shown again after saving.
      </p>
      <div className="flex gap-2">
        <Button
          disabled={busy || (!usesLogin && !botToken.trim()) || (messagingPlatformNeedsAppToken(platform) && !appToken.trim())}
          data-testid="settings-messaging-channels-save"
          onClick={() => void submit()}
        >
          Save channel
        </Button>
        <Button variant="outline" disabled={busy} onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/**
 * Issues a one-use `/link` code for an open task (specs/channel-context-link.row1373.md). The code is
 * shown here once and kept only in Main's memory; the task list is this window's Agent Manager list.
 */
function ContextLinkForm() {
  const platform = useOptionalPlatform();
  const projects = useAgentManagerProjects("Chats");
  const { groups } = useAgentManagerData(projects);
  const tasks = groups.flatMap((group) => group.entries);
  const [taskId, setTaskId] = useState<string>("");
  const [issued, setIssued] = useState<{ code: string; expiresAt: number; title: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const selected = tasks.find((entry) => entry.taskId === taskId);

  const create = async () => {
    if (!selected || !platform?.runMessagingChannelsCommand) return;
    setBusy(true);
    try {
      const result = await platform.runMessagingChannelsCommand({
        type: "createContextLink",
        taskId: selected.taskId,
        workspace: selected.workspaceIdentity?.trim() || selected.workspacePath,
      });
      if (!result.ok || !result.contextLink) {
        toast(result.ok ? "Orvlet could not create a link code." : result.message, { variant: "warning" });
        return;
      }
      setIssued({ ...result.contextLink, title: selected.title || "Untitled task" });
    } catch (error) {
      logger.warn("[messaging-channels] link code failed", { error });
      toast("Orvlet could not create a link code.", { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3 px-4 py-4" data-testid="settings-messaging-channels-context-link">
      <SettingsRow
        label="Task"
        control={
          <Select value={taskId} disabled={busy || tasks.length === 0} onValueChange={setTaskId}>
            <SelectTrigger size="lg" className="w-full min-w-0 justify-between" aria-label="Task to continue" data-testid="settings-messaging-channels-link-task">
              <SelectValue placeholder={tasks.length === 0 ? "No open tasks" : "Choose a task"} />
            </SelectTrigger>
            <SelectContent>
              {tasks.map((entry) => (
                <SelectItem key={entry.key} value={entry.taskId}>
                  {entry.title || "Untitled task"}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      <Button disabled={busy || !selected} data-testid="settings-messaging-channels-link-create" onClick={() => void create()}>
        Create link code
      </Button>
      {issued ? (
        <p className="text-ui-base" role="status" data-testid="settings-messaging-channels-link-code">
          Send <span className="font-mono font-medium">/link {issued.code}</span> to your bot to continue “{issued.title}”. The code works once
          and expires at {new Date(issued.expiresAt).toLocaleTimeString()}.
        </p>
      ) : null}
    </div>
  );
}
