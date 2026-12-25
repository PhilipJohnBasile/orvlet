import { useEffect, useMemo, useState } from "react";
import {
  MESSAGING_CHANNELS_MAX_CHAT_MODELS,
  MESSAGING_PLATFORM_LABELS,
  messagingPlatformNeedsAppToken,
  messagingPlatformUsesLogin,
  type MessagingChannelChatModel,
  type MessagingChannelsCommand,
  type MessagingChannelView,
} from "@orvlet/shared";
import { useAgentManagerProjects } from "@/agent-manager/useAgentManagerData.js";
import { QrCodeImage } from "@/components/QrCodeImage.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { buildMcpBridgeWorkspaces } from "@/mcp-bridge/mcpBridgeProjection.js";
import { useRemoteStartModels } from "@/remote-control/RemoteStartWorkers.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { MessagingChannelProjectsRow } from "@/settings/MessagingChannelProjectsRow.js";
import { MessagingChannelReplyRow } from "@/settings/MessagingChannelReplyRow.js";

/** Runs a Settings command; shows `success` (or the command's message) and resolves whether it worked. */
export type RunChannelsCommand = (command: MessagingChannelsCommand, success?: string) => Promise<boolean>;

const NO_PROJECT = "__none__";

function formatTime(at: number): string {
  return new Date(at).toLocaleString();
}

function statusText(channel: MessagingChannelView, now: number): string {
  const status = channel.status;
  if (!channel.hasToken) return messagingPlatformUsesLogin(channel.platform) ? "Not logged in. Log in with WeChat below." : "No token saved.";
  switch (status.connection) {
    case "connected":
      return `Connected${status.botName ? ` as ${status.botName}` : ""}.`;
    case "connecting":
      return "Connecting…";
    case "reconnecting": {
      const seconds = status.reconnectAt ? Math.max(0, Math.round((status.reconnectAt - now) / 1000)) : 0;
      return seconds > 0 ? `Reconnecting in ${seconds} s.` : "Reconnecting…";
    }
    case "stopped":
      return "Stopped.";
    default:
      return channel.enabled ? "Starting…" : "Off. Nothing connects.";
  }
}

/** One channel in Settings → Messaging channels (specs/messaging-channels.md, "Settings"). */
export function MessagingChannelCard({ channel, busy, run }: { channel: MessagingChannelView; busy: boolean; run: RunChannelsCommand }) {
  const projects = useAgentManagerProjects("Chats");
  const workspaces = useMemo(
    () => buildMcpBridgeWorkspaces(projects.filter((project) => !project.isNoProject)),
    [projects],
  );
  const [now, setNow] = useState(() => Date.now());
  const [senderDraft, setSenderDraft] = useState("");
  const [codeDraft, setCodeDraft] = useState("");
  const [tokenOpen, setTokenOpen] = useState(false);
  const [botToken, setBotToken] = useState("");
  const [appToken, setAppToken] = useState("");
  const loginActive = channel.login?.status === "requesting" || channel.login?.status === "waiting" || channel.login?.status === "scanned";
  const ticking = Boolean(channel.pairing) || channel.status.connection === "reconnecting" || loginActive;
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [ticking]);

  const id = channel.id;
  const testId = (suffix: string) => `settings-messaging-channel-${suffix}`;
  const defaultValue = channel.defaultWorkspace?.key ?? NO_PROJECT;
  const savedMissing = channel.defaultWorkspace && !workspaces.some((workspace) => workspace.workspace === channel.defaultWorkspace?.key);
  const pairingSeconds = channel.pairing ? Math.max(0, Math.round((channel.pairing.expiresAt - now) / 1000)) : 0;

  const saveToken = async () => {
    await run(
      { type: "setToken", channelId: id, botToken: botToken.trim(), ...(messagingPlatformNeedsAppToken(channel.platform) ? { appToken: appToken.trim() } : {}) },
      "Token replaced.",
    );
    setBotToken("");
    setAppToken("");
    setTokenOpen(false);
  };

  return (
    <div data-testid={testId(id)}>
      <SettingsSubsection title={channel.name} description={`${MESSAGING_PLATFORM_LABELS[channel.platform]} bot`}>
        <SwitchRow
          label="Enabled"
          description={statusText(channel, now)}
          checked={channel.enabled}
          disabled={busy || !channel.hasToken}
          testId={testId("enabled")}
          onChange={(enabled) => void run({ type: "update", channelId: id, enabled })}
        />
        {channel.status.lastError ? (
          <p className="px-4 py-3 text-ui-base text-foreground-subtle" role="status" data-testid={testId("error")}>
            {channel.status.lastError}
            {channel.status.lastErrorAt ? ` (${formatTime(channel.status.lastErrorAt)})` : ""}
            {channel.enabled && channel.status.connection === "stopped" ? (
              <Button variant="link" className="ml-2 h-auto p-0" disabled={busy} onClick={() => void run({ type: "reconnect", channelId: id })}>
                Reconnect
              </Button>
            ) : null}
          </p>
        ) : null}
        <SettingsRow
          label="Default project"
          description="New tasks from this chat start here, with the project's default model."
          controlLayout="wide"
          control={
            <Select
              value={defaultValue}
              disabled={busy}
              onValueChange={(value) => {
                const workspace = workspaces.find((candidate) => candidate.workspace === value);
                void run({
                  type: "update",
                  channelId: id,
                  defaultWorkspace: workspace ? { key: workspace.workspace, label: workspace.name } : null,
                });
              }}
            >
              <SelectTrigger size="lg" className="w-full min-w-0 justify-between" aria-label="Default project" data-testid={testId("project")}>
                <SelectValue placeholder="Choose a project" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NO_PROJECT}>No default project</SelectItem>
                {savedMissing && channel.defaultWorkspace ? (
                  <SelectItem value={channel.defaultWorkspace.key}>{`${channel.defaultWorkspace.label} (not open)`}</SelectItem>
                ) : null}
                {workspaces.map((workspace) => (
                  <SelectItem key={workspace.workspace} value={workspace.workspace}>
                    {workspace.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
        <MessagingChannelProjectsRow channel={channel} workspaces={workspaces} busy={busy} run={run} />
        <SwitchRow
          label="Approve from chat"
          description="Let allowed senders answer approvals with /approve or /deny. Full access is never offered, and high-risk requests, Computer Use and files that may contain secrets are still approved only in Orvlet."
          checked={channel.approveFromChat}
          disabled={busy}
          testId={testId("approve-from-chat")}
          onChange={(approveFromChat) => void run({ type: "update", channelId: id, approveFromChat })}
        />
        <MessagingChannelReplyRow channel={channel} busy={busy} run={run} />
      </SettingsSubsection>

      {messagingPlatformUsesLogin(channel.platform) ? <WechatLoginSection channel={channel} busy={busy} run={run} now={now} /> : null}

      <ChatChoicesSection channel={channel} busy={busy} run={run} />

      <SettingsSubsection
        title="Allowed senders"
        description={
          channel.platform === "feishu"
            ? "Only direct messages from these people, and their group messages that @-mention the bot, are read. Everyone else is ignored and listed below."
            : "Only direct messages from these people are read. Everyone else is ignored and listed below."
        }
      >
        {channel.allowedSenders.length === 0 ? <p className="px-4 py-3 text-ui-base text-foreground-subtle">No one yet.</p> : null}
        {channel.allowedSenders.map((sender) => (
          <SettingsRow
            key={sender.id}
            label={sender.label || sender.id}
            description={`ID ${sender.id} · added ${formatTime(sender.addedAt)}`}
            control={
              <Button
                variant="outline"
                disabled={busy}
                data-testid={testId("remove-sender")}
                data-sender={sender.id}
                onClick={() => void run({ type: "removeSender", channelId: id, senderId: sender.id })}
              >
                Remove
              </Button>
            }
          />
        ))}
        {channel.pairing ? (
          <div className="space-y-2 px-4 py-4" data-testid={testId("pairing")}>
            <p className="text-ui-base">
              Send any direct message to the bot now. It answers with a code; type that code here. Expires in{" "}
              {Math.floor(pairingSeconds / 60)}:{String(pairingSeconds % 60).padStart(2, "0")}.
            </p>
            <div className="flex gap-2">
              <Input aria-label="Pairing code" value={codeDraft} maxLength={12} disabled={busy} data-testid={testId("pairing-code")} onChange={(event) => setCodeDraft(event.target.value)} />
              <Button
                disabled={busy || !codeDraft.trim()}
                data-testid={testId("pairing-confirm")}
                onClick={() => void run({ type: "confirmPairing", channelId: id, code: codeDraft }).then(() => setCodeDraft(""))}
              >
                Confirm
              </Button>
              <Button variant="outline" disabled={busy} onClick={() => void run({ type: "cancelPairing", channelId: id })}>
                Stop pairing
              </Button>
            </div>
          </div>
        ) : (
          <SettingsRow
            label="Pair a sender"
            description={channel.enabled ? "The bot sends a one-time code that you type here." : "Turn the channel on first."}
            control={
              <Button variant="outline" disabled={busy || !channel.enabled} data-testid={testId("pair")} onClick={() => void run({ type: "startPairing", channelId: id })}>
                Pair a sender
              </Button>
            }
          />
        )}
        <SettingsRow
          label="Add by ID"
          description="The sender's user ID on the platform."
          control={
            <div className="flex gap-2">
              <Input aria-label="Sender ID" value={senderDraft} maxLength={64} disabled={busy} onChange={(event) => setSenderDraft(event.target.value)} />
              <Button
                variant="outline"
                disabled={busy || !senderDraft.trim()}
                onClick={() => void run({ type: "addSender", channelId: id, senderId: senderDraft.trim() }).then((ok) => ok && setSenderDraft(""))}
              >
                Add
              </Button>
            </div>
          }
        />
      </SettingsSubsection>

      <SettingsSubsection title="Ignored senders" description="Recent messages from people who are not allowed, or from group chats. The text is not kept.">
        {channel.ignored.length === 0 ? (
          <p className="px-4 py-3 text-ui-base text-foreground-subtle">None.</p>
        ) : (
          <ul className="divide-y divide-border" data-testid={testId("ignored")}>
            {channel.ignored.map((entry, index) => (
              <li key={`${entry.at}-${index}`} className="px-4 py-2 text-ui-base">
                {entry.label || entry.senderId} <span className="text-foreground-subtle">(ID {entry.senderId})</span>
                {entry.reason === "notDirect" ? " in a group chat" : ""}
                <span className="ml-2 text-ui-sm text-foreground-subtle">{formatTime(entry.at)}</span>
              </li>
            ))}
          </ul>
        )}
      </SettingsSubsection>

      <SettingsSubsection title={messagingPlatformUsesLogin(channel.platform) ? "Removal" : "Token and removal"}>
        {messagingPlatformUsesLogin(channel.platform) ? null : tokenOpen ? (
          <div className="space-y-2 px-4 py-4">
            <Input type="password" autoComplete="off" aria-label="New bot token" placeholder="New bot token" value={botToken} disabled={busy} onChange={(event) => setBotToken(event.target.value)} />
            {channel.platform === "slack" ? (
              <Input type="password" autoComplete="off" aria-label="New app-level token" placeholder="New app-level token (xapp-…)" value={appToken} disabled={busy} onChange={(event) => setAppToken(event.target.value)} />
            ) : null}
            {channel.platform === "teams" ? (
              <Input type="password" autoComplete="off" aria-label="Microsoft App ID" placeholder="Microsoft App ID (or App ID/tenant ID)" value={appToken} disabled={busy} onChange={(event) => setAppToken(event.target.value)} />
            ) : null}
            {channel.platform === "feishu" ? (
              <Input type="password" autoComplete="off" aria-label="App ID" placeholder="App ID (cli_…)" value={appToken} disabled={busy} onChange={(event) => setAppToken(event.target.value)} />
            ) : null}
            <div className="flex gap-2">
              <Button disabled={busy || !botToken.trim()} onClick={() => void saveToken()}>
                Save token
              </Button>
              <Button variant="outline" disabled={busy} onClick={() => setTokenOpen(false)}>
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <SettingsRow
            label="Replace token"
            description={channel.hasToken ? "A token is saved in the keychain. It is never shown." : "No token saved."}
            control={
              <Button variant="outline" disabled={busy} onClick={() => setTokenOpen(true)}>
                Replace token
              </Button>
            }
          />
        )}
        <SettingsRow
          label="Remove channel"
          description="Disconnects and deletes the token, the allowed senders and the chat links. Tasks stay in Orvlet."
          control={
            <Button variant="outline" disabled={busy} data-testid={testId("remove")} onClick={() => void run({ type: "remove", channelId: id }, "Channel removed.")}>
              Remove channel
            </Button>
          }
        />
      </SettingsSubsection>
    </div>
  );
}

const LOGIN_STATUS_TEXT: Record<NonNullable<MessagingChannelView["login"]>["status"], string> = {
  requesting: "Asking WeChat for a login code…",
  waiting: "Scan this code with WeChat on your phone, then confirm on the phone.",
  scanned: "Scanned. Confirm the login on your phone.",
  confirmed: "Logged in.",
  expired: "The login code expired.",
  failed: "The login did not finish.",
  cancelled: "The login was cancelled.",
};

/** WeChat's QR login (specs/messaging-channels.md, "WeChat and Feishu", row 1620). */
function WechatLoginSection({ channel, busy, run, now }: { channel: MessagingChannelView; busy: boolean; run: RunChannelsCommand; now: number }) {
  const login = channel.login ?? null;
  const active = login?.status === "requesting" || login?.status === "waiting" || login?.status === "scanned";
  const seconds = login ? Math.max(0, Math.round((login.expiresAt - now) / 1000)) : 0;
  const testId = (suffix: string) => `settings-messaging-channel-login-${suffix}`;
  return (
    <SettingsSubsection
      title="WeChat login"
      description="Log in with the WeChat account that will talk to Orvlet. The person who scans the code is added to the allowed senders. The bot token stays in this Mac's keychain."
    >
      {login ? (
        <div className="space-y-3 px-4 py-4" data-testid={testId("panel")} data-status={login.status}>
          <p className="text-ui-base" role="status" data-testid={testId("status")}>
            {login.message ?? LOGIN_STATUS_TEXT[login.status]}
            {active ? ` Expires in ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}.` : ""}
          </p>
          {active && login.qrText ? <QrCodeImage text={login.qrText} label="WeChat login QR code" testId={testId("qr")} /> : null}
        </div>
      ) : null}
      <SettingsRow
        label={channel.hasToken ? "Log in again" : "Log in with WeChat"}
        description={channel.hasToken ? "Replaces the saved login. Use it after WeChat ends the session." : "Shows a code to scan with WeChat on your phone."}
        control={
          active ? (
            <Button variant="outline" disabled={busy} data-testid={testId("cancel")} onClick={() => void run({ type: "cancelLogin", channelId: channel.id })}>
              Cancel login
            </Button>
          ) : (
            <Button variant="outline" disabled={busy} data-testid={testId("start")} onClick={() => void run({ type: "startLogin", channelId: channel.id })}>
              {channel.hasToken ? "Log in again" : "Log in with WeChat"}
            </Button>
          )
        }
      />
    </SettingsSubsection>
  );
}

/** The models and plan mode a chat may choose with /model and /mode (row 1620). */
function ChatChoicesSection({ channel, busy, run }: { channel: MessagingChannelView; busy: boolean; run: RunChannelsCommand }) {
  const models = useRemoteStartModels();
  const allowed = channel.chatModels ?? [];
  const isAllowed = (provider: string, model: string) => allowed.some((entry) => entry.provider === provider && entry.model === model);
  // Saved models this window does not offer stay listed so they can be removed.
  const missing = allowed.filter((entry) => !models.some((model) => model.provider === entry.provider && model.model === entry.model));
  const setModels = (next: MessagingChannelChatModel[]) =>
    void run({ type: "update", channelId: channel.id, chatModels: next.slice(0, MESSAGING_CHANNELS_MAX_CHAT_MODELS) });
  const testId = (suffix: string) => `settings-messaging-channel-${suffix}`;
  return (
    <SettingsSubsection
      title="Model and mode from chat"
      description="A chat can choose only what you allow here: /model picks one of these models for new tasks, and /mode switches between Ask before changes and plan mode. A chat can never choose Edit automatically or Full access."
    >
      <div className="space-y-2 px-4 py-3" data-testid={testId("chat-models")}>
        {models.length === 0 && missing.length === 0 ? (
          <p className="text-ui-base text-foreground-subtle">No models are available. Set up a provider in Models.</p>
        ) : null}
        {models.map((model) => {
          const label = `${model.providerName} · ${model.model}`;
          const checked = isAllowed(model.provider, model.model);
          return (
            <label key={`${model.provider}/${model.model}`} className="flex items-start gap-2 text-ui-base">
              <Checkbox
                aria-label={`Allow ${label}`}
                data-testid={testId("chat-model")}
                data-model={`${model.provider}/${model.model}`}
                checked={checked}
                disabled={busy || (!checked && allowed.length >= MESSAGING_CHANNELS_MAX_CHAT_MODELS)}
                onCheckedChange={(value) =>
                  setModels(
                    value === true
                      ? [...allowed, { provider: model.provider, model: model.model, label }]
                      : allowed.filter((entry) => !(entry.provider === model.provider && entry.model === model.model)),
                  )
                }
                className="mt-0.5"
              />
              <span>{label}</span>
            </label>
          );
        })}
        {missing.map((entry) => (
          <label key={`missing:${entry.provider}/${entry.model}`} className="flex items-start gap-2 text-ui-base text-foreground-subtle">
            <Checkbox
              aria-label={`Allow ${entry.label}`}
              checked
              disabled={busy}
              onCheckedChange={() => setModels(allowed.filter((candidate) => candidate !== entry))}
              className="mt-0.5"
            />
            <span>{`${entry.label || `${entry.provider}/${entry.model}`} (not available in this window)`}</span>
          </label>
        ))}
      </div>
      <SwitchRow
        label="Plan mode from chat"
        description="Let a chat send /mode plan. Plan mode still asks before changes."
        checked={channel.chatPlanMode === true}
        disabled={busy}
        testId={testId("chat-plan-mode")}
        onChange={(chatPlanMode) => void run({ type: "update", channelId: channel.id, chatPlanMode })}
      />
    </SettingsSubsection>
  );
}
