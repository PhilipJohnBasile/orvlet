// `/model` and `/mode` from a chat (specs/messaging-channels.md, "Model and mode from a chat",
// row 1620). Pure. A chat chooses only inside the owner's on-Mac allowlist of its channel: one of
// the allowed models, and ask or (when the owner allowed it) plan. Nothing here can select Edit
// automatically, Full access or a model outside the list. Choices are per chat, memory only.
// `/project` (row 1620) chooses only inside the channel's workspace scope: the default project
// plus the projects the owner ticked, compared by workspace key.
import type { MessagingChannelChatModel, MessagingChannelConfig, MessagingChannelWorkspace } from "@orvlet/shared/messaging-channels";

export interface ChatChoice {
  model: MessagingChannelChatModel | null;
  plan: boolean;
  /** The project new tasks start in; null = the channel's default project. */
  workspace?: MessagingChannelWorkspace | null;
}

export const DEFAULT_CHAT_CHOICE: ChatChoice = { model: null, plan: false, workspace: null };

/** The channel's workspace scope: the default project first, then the ticked ones, by key. */
export function channelWorkspaceScope(config: MessagingChannelConfig): MessagingChannelWorkspace[] {
  const scope: MessagingChannelWorkspace[] = [];
  for (const workspace of [...(config.defaultWorkspace ? [config.defaultWorkspace] : []), ...(config.chatWorkspaces ?? [])]) {
    if (!scope.some((entry) => entry.key === workspace.key)) scope.push(workspace);
  }
  return scope;
}

function projectName(workspace: MessagingChannelWorkspace): string {
  return workspace.label.trim() || workspace.key;
}

/**
 * Where the chat's next task starts: its chosen project while it is still in scope, else the
 * default. A chosen project that left the scope is refused once (the chat returns to the default).
 */
export function chatStartWorkspace(
  config: MessagingChannelConfig,
  choice: ChatChoice | undefined,
): { kind: "ok"; workspace: MessagingChannelWorkspace } | { kind: "noDefault" } | { kind: "notAllowed" } {
  const chosen = choice?.workspace ?? null;
  if (chosen) {
    const inScope = channelWorkspaceScope(config).find((entry) => entry.key === chosen.key);
    return inScope ? { kind: "ok", workspace: inScope } : { kind: "notAllowed" };
  }
  return config.defaultWorkspace ? { kind: "ok", workspace: config.defaultWorkspace } : { kind: "noDefault" };
}

/**
 * The project the chat's next task may start in, or the reply that refuses it: no default, or a
 * chosen project that left the scope (the chat then returns to the default).
 */
export function resolveStartWorkspace(
  config: MessagingChannelConfig,
  choice: ChatChoice | undefined,
): { workspace: MessagingChannelWorkspace } | { reply: string; next?: ChatChoice; refused?: "workspace-not-allowed" } {
  const start = chatStartWorkspace(config, choice);
  if (start.kind === "ok") return { workspace: start.workspace };
  if (start.kind === "noDefault") return { reply: "Choose a default project for this channel in Orvlet → Settings → Messaging channels." };
  return { reply: PROJECT_NO_LONGER_ALLOWED_TEXT, next: { ...(choice ?? DEFAULT_CHAT_CHOICE), workspace: null }, refused: "workspace-not-allowed" };
}

export const PROJECT_NOT_ALLOWED_TEXT = "That project is not allowed for this channel. Send /project to see the list.";
export const PROJECT_NO_LONGER_ALLOWED_TEXT = "That project is no longer allowed for this channel. Send /project to choose another.";

export function answerProjectCommand(
  config: MessagingChannelConfig,
  current: ChatChoice,
  choice: string | null,
): { reply: string; next: ChatChoice; refused?: "workspace-not-allowed" } {
  const scope = channelWorkspaceScope(config);
  if (!config.defaultWorkspace) {
    return { reply: "Choose a default project for this channel in Orvlet → Settings → Messaging channels.", next: current };
  }
  const start = chatStartWorkspace(config, current);
  const now = start.kind === "ok" ? projectName(start.workspace) : projectName(config.defaultWorkspace);
  if (!choice) {
    const list = scope.map((workspace, index) => `${index + 1}. ${projectName(workspace)}${index === 0 ? " (default)" : ""}`).join("\n");
    return {
      reply: `Projects you can choose with /project and a number:\n${list}\nNow: ${now}.${scope.length === 1 ? " The owner can allow more in Orvlet → Settings → Messaging channels." : ""}`,
      next: current,
    };
  }
  const wanted = choice.trim();
  if (wanted.toLowerCase() === "default") {
    return { reply: `New tasks from this chat start in ${projectName(config.defaultWorkspace)}.`, next: { ...current, workspace: null } };
  }
  const index = /^\d{1,2}$/u.test(wanted) ? Number(wanted) - 1 : -1;
  const match =
    scope[index] ??
    scope.find((workspace) => workspace.key === wanted || (workspace.label.trim() !== "" && workspace.label.trim().toLowerCase() === wanted.toLowerCase()));
  if (!match) return { reply: PROJECT_NOT_ALLOWED_TEXT, next: current, refused: "workspace-not-allowed" };
  const isDefault = match.key === config.defaultWorkspace.key;
  return { reply: `New tasks from this chat start in ${projectName(match)}.`, next: { ...current, workspace: isDefault ? null : match } };
}

const sameModel = (a: { provider: string; model: string }, b: { provider: string; model: string }) =>
  a.provider === b.provider && a.model === b.model;

/**
 * What the next task or follow-up may use now: the chosen model only while it is still allowed,
 * plan only while plan mode is still allowed. A change in Settings applies at the next message.
 */
export function effectiveChatChoice(
  config: MessagingChannelConfig,
  choice: ChatChoice | undefined,
): { model?: { provider: string; model: string }; planEnabled: boolean } {
  const allowed = config.chatModels ?? [];
  const model = choice?.model && allowed.some((candidate) => sameModel(candidate, choice.model!)) ? choice.model : null;
  return {
    ...(model ? { model: { provider: model.provider, model: model.model } } : {}),
    planEnabled: Boolean(choice?.plan && config.chatPlanMode === true),
  };
}

function modelName(model: MessagingChannelChatModel): string {
  return model.label.trim() || `${model.provider}/${model.model}`;
}

export function answerModelCommand(
  config: MessagingChannelConfig,
  current: ChatChoice,
  choice: string | null,
): { reply: string; next: ChatChoice } {
  const allowed = config.chatModels ?? [];
  if (allowed.length === 0) {
    return {
      reply: "Choosing a model from this chat is off. Allow models in Orvlet → Settings → Messaging channels.",
      next: current,
    };
  }
  const active = effectiveChatChoice(config, current).model;
  const activeName = active ? modelName(allowed.find((candidate) => sameModel(candidate, active))!) : "the project's default model";
  if (!choice) {
    const list = allowed.map((model, index) => `${index + 1}. ${modelName(model)}`).join("\n");
    return { reply: `Models you can choose with /model <number>:\n${list}\nNow: ${activeName}.`, next: current };
  }
  const wanted = choice.trim().toLowerCase();
  if (wanted === "default") {
    return { reply: "New tasks from this chat use the project's default model.", next: { ...current, model: null } };
  }
  const index = /^\d{1,2}$/u.test(wanted) ? Number(wanted) - 1 : -1;
  const match =
    allowed[index] ??
    allowed.find(
      (model) =>
        modelName(model).toLowerCase() === wanted ||
        model.model.toLowerCase() === wanted ||
        `${model.provider}/${model.model}`.toLowerCase() === wanted,
    );
  if (!match) return { reply: "That model is not one you can choose from this chat. Send /model to see the list.", next: current };
  return { reply: `New tasks from this chat use ${modelName(match)}.`, next: { ...current, model: match } };
}

export function answerModeCommand(
  config: MessagingChannelConfig,
  current: ChatChoice,
  choice: string | null,
): { reply: string; next: ChatChoice } {
  const planAllowed = config.chatPlanMode === true;
  const now = effectiveChatChoice(config, current).planEnabled ? "plan" : "ask";
  if (!choice) {
    return {
      reply: `Mode: ${now === "plan" ? "plan (Orvlet plans first and asks before changes)" : "ask (Ask before changes)"}.${
        planAllowed ? " Send /mode ask or /mode plan to switch." : ""
      }`,
      next: current,
    };
  }
  if (choice === "ask") return { reply: "Mode: ask (Ask before changes).", next: { ...current, plan: false } };
  if (choice === "plan") {
    if (!planAllowed) {
      return { reply: "Plan mode from this chat is off. Turn it on in Orvlet → Settings → Messaging channels.", next: current };
    }
    return { reply: "Mode: plan. Orvlet plans first and still asks before changes.", next: { ...current, plan: true } };
  }
  return { reply: "Only ask and plan can be chosen from a chat.", next: current };
}

/** `/model`, `/mode` or `/project` (row 1620): the reply and the chat's next choice. */
export function answerChoiceCommand(
  kind: "model" | "mode" | "project",
  config: MessagingChannelConfig,
  current: ChatChoice,
  choice: string | null,
): { reply: string; next: ChatChoice; refused?: "workspace-not-allowed" } {
  if (kind === "model") return answerModelCommand(config, current, choice);
  if (kind === "mode") return answerModeCommand(config, current, choice);
  return answerProjectCommand(config, current, choice);
}
