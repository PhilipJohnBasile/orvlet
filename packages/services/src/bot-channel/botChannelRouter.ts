// Bot channel router (specs/bot-channel.md, "Router", row 1620): one configured bot account's
// chat brain. It admits owner-bound senders, binds new senders by a time-limited code, runs chat
// commands (status, new task, project/model/mode switches, approvals), and drives replies through
// a platform reply sink at the account's reply granularity. Task work goes through the injected
// session port; the router never chooses Full access, never widens a binding's workspace scope and
// never answers a high-risk approval with approve.
import { randomInt } from "node:crypto";
import {
  BOT_BIND_CODE_TTL_MS,
  BOT_HELP_TEXT,
  botTaskInputForMode,
  decideBotAdmission,
  formatBindCode,
  parseBotCommand,
  redeemBindCode,
  type BotAccount,
  type BotApprovalAnswer,
  type BotBindCode,
  type BotBinding,
  type BotChatRunMode,
  type BotInbound,
} from "@orvlet/shared";
import type {
  BotConversationRef,
  BotDecisionHandle,
  BotPendingDecision,
  BotReplySink,
  BotRouterOutcome,
  BotSessionPort,
  BotTaskEvent,
  BotTaskReplyHandle,
  BotTaskReplyState,
} from "./botChannelTypes.js";

interface ConversationState {
  workspace: string | null;
  model: string | null;
  mode: BotChatRunMode;
  taskId: string | null;
}

interface TaskReply {
  ref: BotConversationRef;
  senderId: string;
  handle: BotTaskReplyHandle;
  state: BotTaskReplyState;
  toolIndex: Map<string, number>;
  lastPushAt: number;
  pending: Promise<void>;
}

const HIGH_RISK_REFUSAL = "This approval is high-risk. Approve it on the Mac; from chat you can only deny it.";

export interface BotChannelRouter {
  readonly account: BotAccount;
  issueBindCode(input: { label: string; workspaces?: readonly string[] }): BotBindCode;
  /** Owner action on the Mac (WeChat QR login confirms the scanning user directly). */
  bindOwner(input: { senderId: string; label: string; workspaces?: readonly string[] }): BotBinding;
  unbind(bindingId: string): boolean;
  bindings(): readonly BotBinding[];
  setEnabled(enabled: boolean): void;
  handleInbound(message: BotInbound, ref: BotConversationRef): Promise<BotRouterOutcome>;
  /** A decision answered through a platform control (Feishu card button). */
  handleDecision(operatorId: string, answer: BotApprovalAnswer): Promise<BotRouterOutcome>;
  taskEvent(taskId: string, event: BotTaskEvent): Promise<void>;
  /** Waits for queued reply updates (tests and orderly shutdown). */
  flush(): Promise<void>;
}

export function createBotChannelRouter(deps: {
  account: BotAccount;
  sink: BotReplySink;
  session: BotSessionPort;
  now?: () => number;
  randomUint32?: () => number;
  /** Minimum spacing between in-place updates while a task streams. */
  updateSpacingMs?: number;
  initialBindings?: readonly BotBinding[];
}): BotChannelRouter {
  const account = { ...deps.account, workspaces: [...deps.account.workspaces], allowedModels: [...deps.account.allowedModels] };
  const now = deps.now ?? Date.now;
  const random = deps.randomUint32 ?? (() => randomInt(0, 2 ** 32 - 1));
  const spacing = deps.updateSpacingMs ?? 800;
  let bindings: BotBinding[] = (deps.initialBindings ?? []).map((binding) => ({ ...binding, workspaces: [...binding.workspaces] }));
  const codes: BotBindCode[] = [];
  let failedBindAttempts = 0;
  const conversations = new Map<string, ConversationState>();
  const replies = new Map<string, TaskReply>();
  const decisions = new Map<string, { decision: BotPendingDecision; senderId: string; handle: BotDecisionHandle }>();

  const scoped = (workspaces: readonly string[] | undefined) =>
    (workspaces ?? account.workspaces).filter((workspace) => account.workspaces.includes(workspace));

  function conversationFor(binding: BotBinding): ConversationState {
    const key = binding.senderId;
    let state = conversations.get(key);
    if (!state) {
      state = { workspace: binding.workspaces[0] ?? null, model: null, mode: "ask", taskId: null };
      conversations.set(key, state);
    }
    return state;
  }

  function bind(senderId: string, label: string, workspaces: readonly string[]): BotBinding {
    const binding: BotBinding = {
      id: `${account.id}:${senderId}`.slice(0, 128),
      platform: account.platform,
      senderId,
      label,
      pairedAt: now(),
      expiresAt: null,
      revokedAt: null,
      workspaces: [...workspaces],
    };
    bindings = bindings.filter((existing) => !(existing.platform === binding.platform && existing.senderId === senderId));
    bindings.push(binding);
    conversations.delete(senderId);
    return binding;
  }

  async function say(ref: BotConversationRef, text: string): Promise<void> {
    try {
      await deps.sink.text(ref, text);
    } catch {
      // A failed reply is not retried; the task itself is unaffected.
    }
  }

  function schedule(reply: TaskReply, force: boolean): void {
    const due = force || account.replyGranularity !== "stream" || now() - reply.lastPushAt >= spacing;
    if (!due) return;
    reply.lastPushAt = now();
    const snapshot: BotTaskReplyState = { ...reply.state, tools: reply.state.tools.map((tool) => ({ ...tool })) };
    reply.pending = reply.pending.then(() => reply.handle.update(snapshot)).catch(() => undefined);
  }

  async function startTask(
    binding: BotBinding,
    state: ConversationState,
    text: string,
    ref: BotConversationRef,
  ): Promise<BotRouterOutcome> {
    if (state.workspace === null || !binding.workspaces.includes(state.workspace)) {
      await say(ref, "No allowed project is selected. Use /project to choose one.");
      return { kind: "rejected", message: "no-project" };
    }
    let result: Awaited<ReturnType<BotSessionPort["startTask"]>>;
    try {
      result = await deps.session.startTask({
        accountId: account.id,
        workspace: state.workspace,
        model: state.model,
        input: botTaskInputForMode(text, state.mode),
        conversation: ref,
      });
    } catch {
      await say(ref, "Orvlet could not start the task. Try again in Orvlet.");
      return { kind: "rejected", message: "task-port-failed" };
    }
    if (result.outcome === "refused") {
      await say(ref, result.message);
      return { kind: "rejected", message: result.message };
    }
    state.taskId = result.taskId;
    const initial: BotTaskReplyState = { status: "running", text: "", tools: [] };
    let handle: BotTaskReplyHandle;
    try {
      handle = await deps.sink.openTaskReply(ref, initial);
    } catch {
      handle = { update: async () => undefined };
    }
    replies.set(result.taskId, {
      ref,
      senderId: binding.senderId,
      handle,
      state: initial,
      toolIndex: new Map(),
      lastPushAt: now(),
      pending: Promise.resolve(),
    });
    return { kind: "started", taskId: result.taskId };
  }

  async function answer(senderId: string, answer: BotApprovalAnswer, ref: BotConversationRef | undefined): Promise<BotRouterOutcome> {
    const entry = decisions.get(answer.code);
    if (
      !entry ||
      entry.senderId !== senderId ||
      entry.decision.taskId !== answer.taskId ||
      entry.decision.interactionId !== answer.interactionId
    ) {
      if (ref) await say(ref, "That approval code does not match a pending decision.");
      return { kind: "decision-refused", message: "no-matching-decision" };
    }
    if (answer.action === "approve" && entry.decision.highRisk) {
      if (ref) await say(ref, HIGH_RISK_REFUSAL);
      return { kind: "decision-refused", message: "high-risk" };
    }
    const result = await deps.session.answerApproval(answer).catch(() => ({ ok: false as const, message: "Orvlet could not record the answer." }));
    if (!result.ok) {
      if (ref) await say(ref, result.message);
      return { kind: "decision-refused", message: result.message };
    }
    decisions.delete(answer.code);
    await entry.handle.resolved(result.outcome).catch(() => undefined);
    return { kind: "decision-answered", outcome: result.outcome };
  }

  return {
    get account() {
      return { ...account, workspaces: [...account.workspaces], allowedModels: [...account.allowedModels] };
    },

    issueBindCode(input) {
      const code: BotBindCode = {
        code: formatBindCode(random()),
        accountId: account.id,
        platform: account.platform,
        label: input.label,
        workspaces: scoped(input.workspaces),
        issuedAt: now(),
        expiresAt: now() + BOT_BIND_CODE_TTL_MS,
        usedAt: null,
      };
      // Issuing a fresh code is the owner's reset of failed attempts.
      failedBindAttempts = 0;
      codes.push(code);
      return { ...code, workspaces: [...code.workspaces] };
    },

    bindOwner(input) {
      return bind(input.senderId, input.label, scoped(input.workspaces));
    },

    unbind(bindingId) {
      const binding = bindings.find((entry) => entry.id === bindingId);
      if (!binding || binding.revokedAt !== null) return false;
      binding.revokedAt = now();
      conversations.delete(binding.senderId);
      for (const [code, entry] of decisions) if (entry.senderId === binding.senderId) decisions.delete(code);
      return true;
    },

    bindings() {
      return bindings.map((binding) => ({ ...binding, workspaces: [...binding.workspaces] }));
    },

    setEnabled(enabled) {
      account.enabled = enabled;
    },

    async handleInbound(message, ref) {
      if (!account.enabled) return { kind: "ignored", reason: "account-disabled" };
      const command = parseBotCommand(message.text);
      if (command.kind === "bind") {
        // Binding needs no prior pairing, but keeps the timestamp and group-mention rules.
        const probe = decideBotAdmission(
          message,
          [{ id: "probe", platform: message.platform, senderId: message.senderId, label: "", pairedAt: 0, expiresAt: null, revokedAt: null, workspaces: ["probe"] }],
          now(),
          "probe",
        );
        if (!probe.admitted) return { kind: "refused", reason: probe.reason };
        const redemption = redeemBindCode(
          codes,
          { accountId: account.id, platform: message.platform, code: command.code, failedAttempts: failedBindAttempts },
          now(),
        );
        if (!redemption.ok) {
          if (redemption.reason !== "too-many-attempts") failedBindAttempts += 1;
          await say(ref, redemption.reason === "too-many-attempts"
            ? "Too many wrong codes. Ask the owner to issue a new code in Orvlet."
            : "That code is not valid. Ask the owner for a new code in Orvlet.");
          return { kind: "bind-refused", reason: redemption.reason };
        }
        redemption.code.usedAt = now();
        const binding = bind(message.senderId, redemption.code.label, redemption.code.workspaces);
        await say(ref, `Bound to Orvlet. Allowed projects: ${binding.workspaces.join(", ") || "none"}. Send /help for commands.`);
        return { kind: "bound", bindingId: binding.id };
      }

      const binding = bindings.find((entry) => entry.platform === message.platform && entry.senderId === message.senderId);
      const state = binding ? conversationFor(binding) : undefined;
      const admission = decideBotAdmission(message, bindings, now(), state?.workspace ?? undefined);
      if (!admission.admitted || !binding || !state) {
        return { kind: "refused", reason: admission.admitted ? "unpaired-sender" : admission.reason };
      }

      switch (command.kind) {
        case "help":
          await say(ref, BOT_HELP_TEXT);
          return { kind: "command", command: "help" };
        case "status": {
          const workspace = state.workspace ?? "none";
          const detail = await deps.session.status({ workspace, taskId: state.taskId }).catch(() => "Status is unavailable.");
          await say(ref, `Project: ${workspace}\nModel: ${state.model ?? "desktop default"}\nMode: ${state.mode === "ask" ? "Ask before changes" : "Plan only"}\n${detail}`);
          return { kind: "command", command: "status" };
        }
        case "project": {
          if (command.name === null) {
            await say(ref, `Allowed projects:\n${binding.workspaces.map((workspace) => `- ${workspace}`).join("\n") || "none"}`);
            return { kind: "command", command: "project-list" };
          }
          const target = binding.workspaces.find((workspace) => workspace === command.name || workspace.split("/").pop() === command.name);
          if (!target) {
            await say(ref, "That project is not allowed for this chat.");
            return { kind: "refused", reason: "workspace-not-allowed" };
          }
          state.workspace = target;
          await say(ref, `Project switched to ${target}.`);
          return { kind: "command", command: "project" };
        }
        case "model": {
          if (command.name === null) {
            await say(ref, `Allowed models:\n${account.allowedModels.map((model) => `- ${model}`).join("\n") || "desktop default only"}`);
            return { kind: "command", command: "model-list" };
          }
          if (!account.allowedModels.includes(command.name)) {
            await say(ref, "That model is not allowed for this bot. The owner sets the list in Orvlet.");
            return { kind: "command", command: "model-refused" };
          }
          state.model = command.name;
          await say(ref, `Model switched to ${command.name}.`);
          return { kind: "command", command: "model" };
        }
        case "mode": {
          if (command.mode === null) {
            await say(ref, "From chat the mode can be ask (Ask before changes) or plan (plan only). Full access is only available on the Mac.");
            return { kind: "command", command: "mode-refused" };
          }
          state.mode = command.mode;
          await say(ref, `Mode switched to ${command.mode === "ask" ? "Ask before changes" : "Plan only"}.`);
          return { kind: "command", command: "mode" };
        }
        case "approve":
        case "deny": {
          const pending = decisions.get(command.code.trim());
          if (!pending) {
            await say(ref, "That approval code does not match a pending decision.");
            return { kind: "decision-refused", message: "no-matching-decision" };
          }
          return answer(
            message.senderId,
            {
              taskId: pending.decision.taskId,
              interactionId: pending.decision.interactionId,
              code: pending.decision.code,
              action: command.kind,
            },
            ref,
          );
        }
        case "unknown":
          await say(ref, `Unknown command /${command.command}. Send /help for commands.`);
          return { kind: "command", command: "unknown" };
        case "new":
          return startTask(binding, state, command.text, ref);
        case "task":
          return startTask(binding, state, command.text, ref);
      }
    },

    async handleDecision(operatorId, decisionAnswer) {
      if (!account.enabled) return { kind: "ignored", reason: "account-disabled" };
      const binding = bindings.find((entry) => entry.platform === account.platform && entry.senderId === operatorId);
      if (!binding || binding.revokedAt !== null || (binding.expiresAt !== null && binding.expiresAt <= now())) {
        return { kind: "refused", reason: binding ? "binding-revoked" : "unpaired-sender" };
      }
      return answer(operatorId, decisionAnswer, undefined);
    },

    async taskEvent(taskId, event) {
      const reply = replies.get(taskId);
      if (!reply) return;
      const granularity = account.replyGranularity;
      switch (event.kind) {
        case "text":
          reply.state = { ...reply.state, text: reply.state.text + event.text };
          if (granularity === "stream" && deps.sink.inPlaceUpdates) schedule(reply, false);
          return;
        case "tool": {
          const tools = [...reply.state.tools];
          const index = reply.toolIndex.get(event.toolCallId);
          if (index === undefined) {
            reply.toolIndex.set(event.toolCallId, tools.length);
            tools.push({ name: event.name, status: event.status });
          } else {
            tools[index] = { name: event.name, status: event.status };
          }
          reply.state = { ...reply.state, tools };
          if (granularity !== "final") schedule(reply, true);
          return;
        }
        case "decision": {
          const decision: BotPendingDecision = {
            taskId,
            interactionId: event.interactionId,
            code: event.code,
            question: event.question,
            highRisk: event.highRisk,
          };
          let handle: BotDecisionHandle;
          try {
            handle = await deps.sink.decision(reply.ref, decision);
          } catch {
            handle = { resolved: async () => undefined };
          }
          decisions.set(event.code, { decision, senderId: reply.senderId, handle });
          return;
        }
        case "done":
          reply.state = {
            ...reply.state,
            status: event.status,
            text: event.text ?? reply.state.text,
          };
          schedule(reply, true);
          await reply.pending;
          replies.delete(taskId);
          for (const [code, entry] of decisions) if (entry.decision.taskId === taskId) decisions.delete(code);
          for (const state of conversations.values()) if (state.taskId === taskId) state.taskId = null;
          return;
      }
    },

    async flush() {
      await Promise.all([...replies.values()].map((reply) => reply.pending));
    },
  };
}
