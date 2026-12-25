// The shared harness of the messaging-channel controller tests (specs/messaging-channels.md,
// "Verification"): a controller with real connectors against the fake platform servers on
// 127.0.0.1, a stand-in keychain, and a scripted window that answers Main's requests like
// MessagingChannelsHost would. Test-only.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type {
  AutomationSlackChannelMessageEvent,
  MessagingChannelsWindowRequest,
  MessagingChannelsWindowResponse,
  MessagingChannelsWindowState,
  MessagingPlatform,
  RemoteTaskDetail,
} from "../packages/shared/src/index.ts";
import { createChannelConnector } from "../packages/desktop/src/main/messagingChannels/channelFactory.ts";
import { ChannelHandoffRegistry } from "../packages/desktop/src/main/messagingChannels/channelHandoff.row1524.ts";
import { MessagingChannelsController } from "../packages/desktop/src/main/messagingChannels/channelsController.ts";
import { ChannelsRelay } from "../packages/desktop/src/main/messagingChannels/channelsRelay.ts";
import { ChannelsStore, type EncryptionPort } from "../packages/desktop/src/main/messagingChannels/channelsStore.ts";
import { FakePlatforms, waitFor } from "./messaging-channels-fakes.ts";

export const TOKENS = {
  telegramToken: "123456789:AAtelegramSecretTokenValue_0123456789",
  slackBotToken: "xoxb-slack-bot-secret-0123456789",
  slackAppToken: "xapp-slack-app-secret-0123456789",
  discordToken: "discord.secret.token.0123456789abcdef",
};
export const SECRETS = Object.values(TOKENS);
export const WORKSPACE = { key: "/work/app", label: "app" };

/** A stand-in for the Keychain: reversible, but the plaintext never appears in the file. */
export const encryption: EncryptionPort = {
  encrypt: async (plaintext) => Buffer.from(plaintext.split("").reverse().join(""), "utf8").toString("base64"),
  decrypt: async (ciphertext) => Buffer.from(ciphertext, "base64").toString("utf8").split("").reverse().join(""),
};

interface ScriptedTask {
  taskId: string;
  busy: boolean;
  unsafeMode: boolean;
  texts: string[];
}

/** One scripted window: answers Main's requests like MessagingChannelsHost would. */
export class ScriptedWindow {
  readonly requests: MessagingChannelsWindowRequest[] = [];
  readonly tasks = new Map<string, ScriptedTask>();
  readonly states: MessagingChannelsWindowState[] = [];
  /** Interaction ids that need the Mac (the window refuses to approve them). */
  readonly needsMac = new Set<string>();
  readonly answered = new Set<string>();
  /** The workspace keys this window has open (row 1620's workspace scope adds a second one). */
  readonly openWorkspaces = new Set<string>([WORKSPACE.key]);
  relay!: ChannelsRelay;

  answer(request: MessagingChannelsWindowRequest): MessagingChannelsWindowResponse {
    const params = request.params as Record<string, string>;
    const fail = (code: "not_found" | "busy" | "refused", message: string): MessagingChannelsWindowResponse => ({
      requestId: request.requestId,
      ok: false,
      error: { code, message },
    });
    if (request.method === "task.start") {
      if (!this.openWorkspaces.has(params.workspace!)) return fail("not_found", "not open");
      const taskId = `task-${this.tasks.size + 1}`;
      this.tasks.set(taskId, { taskId, busy: false, unsafeMode: false, texts: [params.text!] });
      return { requestId: request.requestId, ok: true, result: { taskId } };
    }
    const task = this.tasks.get(params.taskId!);
    if (!task) return fail("not_found", "no task");
    if (request.method === "task.send") {
      if (task.unsafeMode) return fail("refused", "This task is set to change files without asking in Orvlet.");
      if (task.busy) return fail("busy", "busy");
      task.texts.push(params.text!);
      return { requestId: request.requestId, ok: true, result: { baselineItemId: 10 } };
    }
    if (this.answered.has(params.interactionId!)) return { requestId: request.requestId, ok: true, result: { outcome: "stale", message: "This request was already answered." } };
    if (params.action === "approve" && this.needsMac.has(params.interactionId!)) {
      return { requestId: request.requestId, ok: true, result: { outcome: "refused", message: "Approve on your Mac." } };
    }
    this.answered.add(params.interactionId!);
    return { requestId: request.requestId, ok: true, result: { outcome: "done" } };
  }
}

export function detail(taskId: string, status: RemoteTaskDetail["status"], items: RemoteTaskDetail["items"], pending: RemoteTaskDetail["pending"] = null): RemoteTaskDetail {
  return { taskId, title: "Fix the build", status, canStop: status === "running", canReply: status === "done", items, olderItemsOmitted: false, pending };
}

export function assistant(id: number, text: string, streaming = false): RemoteTaskDetail["items"][number] {
  return { kind: "assistant", id, text, streaming, at: 1 };
}

export interface Harness {
  fakes: FakePlatforms;
  controller: MessagingChannelsController;
  window: ScriptedWindow;
  logs: string[];
  storePath: string;
  channelId: string;
}

export async function setup(
  t: TestContext,
  platform: MessagingPlatform = "telegram",
  options: { onChannelPost?: (post: AutomationSlackChannelMessageEvent) => void; handoff?: boolean } = {},
): Promise<Harness> {
  const fakes = new FakePlatforms({ ...TOKENS, discordHeartbeatMs: 1_000 });
  await fakes.start();
  const dir = await mkdtemp(join(tmpdir(), "orvlet-channels-"));
  const storePath = join(dir, "messaging-channels.json");
  const logs: string[] = [];
  const logger = {
    info: (...args: unknown[]) => logs.push(args.map(String).join(" ")),
    warn: (...args: unknown[]) => logs.push(args.map(String).join(" ")),
  };
  const window = new ScriptedWindow();
  const relay = new ChannelsRelay({
    windowOrder: () => [1],
    send: (_windowId, request) => {
      window.requests.push(request);
      setTimeout(() => relay.resolve(1, window.answer(request)), 5);
      return true;
    },
    sendState: (_windowId, state) => window.states.push(state),
    timeoutMs: 2_000,
  });
  window.relay = relay;
  const controller = new MessagingChannelsController({
    store: new ChannelsStore(storePath, encryption),
    ...(options.handoff ? { handoff: new ChannelHandoffRegistry(join(dir, "messaging-channels-handoff.json")) } : {}),
    relay,
    createConnector: (kind, tokens) => {
      const connector = createChannelConnector(kind, tokens, fakes.base);
      if (kind === "telegram") (connector as unknown as { pollTimeoutSeconds: number }).pollTimeoutSeconds = 1;
      return connector;
    },
    logger,
    onStateChanged: () => {},
    ...(options.onChannelPost ? { onChannelPost: options.onChannelPost } : {}),
    backoff: { initialDelayMs: 20, maxDelayMs: 100, jitterRatio: 0, failureWindowMs: 10_000, maxFailuresInWindow: 3, healthyAfterMs: 10_000 },
  });
  await controller.initialize();
  t.after(async () => {
    await controller.shutdown();
    await fakes.stop();
    // A store write that was already in flight at shutdown can land while the folder is removed
    // (ENOTEMPTY under load); retry instead of failing the test on its cleanup.
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const tokens =
    platform === "slack"
      ? { botToken: TOKENS.slackBotToken, appToken: TOKENS.slackAppToken }
      : { botToken: platform === "telegram" ? TOKENS.telegramToken : TOKENS.discordToken };
  const added = await controller.command({ type: "add", platform, name: "My bot", ...tokens });
  assert.ok(added.ok, added.ok ? "" : added.message);
  const channelId = added.state.channels[0]!.id;
  assert.equal(added.state.channels[0]!.enabled, false, "a new channel is saved off");
  assert.equal(JSON.stringify(added.state).includes(tokens.botToken), false, "the state never carries the token");
  const enabled = await controller.command({ type: "update", channelId, enabled: true });
  assert.ok(enabled.ok);
  await waitFor(() => controller.getState().channels[0]!.status.connection === "connected", 5_000, "connected");
  return { fakes, controller, window, logs, storePath, channelId };
}

export function assertNoSecrets(harness: Harness): void {
  for (const line of harness.logs) for (const secret of SECRETS) assert.ok(!line.includes(secret), `token in log: ${line}`);
}

export const CHAT = 77;
export const SENDER = 5;
export const say = (harness: Harness, text: string, extra: { chatType?: string; date?: number; fromId?: number } = {}) =>
  harness.fakes.pushTelegram({ chatId: CHAT, fromId: extra.fromId ?? SENDER, text, username: "tess", ...extra });
export const chatTexts = (harness: Harness) => harness.fakes.textsTo(String(CHAT));

export async function allow(harness: Harness): Promise<void> {
  const result = await harness.controller.command({ type: "addSender", channelId: harness.channelId, senderId: String(SENDER), label: "Tess" });
  assert.ok(result.ok);
}
