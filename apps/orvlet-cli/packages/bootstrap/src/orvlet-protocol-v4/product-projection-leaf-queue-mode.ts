import { sessionAiSchema } from "@orvlet/shared/ai-participants";
import { externalAgentCommandSchema, externalAgentOptionSchema, type ExternalAgentCommand, type ExternalAgentOptionView } from "@orvlet/shared/external-agents";
import { withoutPermissionGrant } from "./product-projection-leaf-config-helpers.js";
import { ProductProjectionSteering2Methods } from "./product-projection-leaf-steering-2.js";
import { computeAvailability, computeInputRouting } from "./projection-state.js";
import type { ExternalAgentIdleCompactionMode, SessionEvent } from "@orvlet/contracts";
import type { ConversationDelta, ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";

/** A catalog announcement is small and untrusted; never grow the snapshot without a bound. */
const MAX_PROJECTED_EXTERNAL_AGENT_COMMANDS = 256;

function projectedExternalAgentCommands(raw: unknown): ExternalAgentCommand[] {
  if (!Array.isArray(raw)) return [];
  const commands: ExternalAgentCommand[] = [];
  for (const item of raw) {
    if (commands.length >= MAX_PROJECTED_EXTERNAL_AGENT_COMMANDS) break;
    const parsed = externalAgentCommandSchema.safeParse(item);
    if (parsed.success) commands.push(parsed.data);
  }
  return commands;
}

function projectedExternalAgentOptions(raw: unknown): ExternalAgentOptionView[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const options: ExternalAgentOptionView[] = [];
  for (const item of raw) {
    if (options.length >= 64) break;
    const parsed = externalAgentOptionSchema.safeParse(item);
    if (parsed.success) options.push(parsed.data);
  }
  return options;
}

function projectedSelectedOptions(raw: unknown): Record<string, string> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string");
  return Object.fromEntries(entries.slice(0, 64));
}

function sameProjectedCommands(
  left: readonly ExternalAgentCommand[] | undefined,
  right: readonly ExternalAgentCommand[],
): boolean {
  if (!left || left.length !== right.length) return false;
  return left.every((command, index) => {
    const other = right[index]!;
    return (
      command.name === other.name &&
      command.description === other.description &&
      (command.inputHint ?? "") === (other.inputHint ?? "")
    );
  });
}


export abstract class ProductProjectionQueueModeMethods extends ProductProjectionSteering2Methods {

  // setAutoDrain: queue.autoDrain permission to turn. autoDrain influence held The Driving
  // (heldQueueInputRequiresChoice)and A Availability area → go to queuePatch The unified recount.
  protected override onQueueAutoDrainChanged(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as { autoDrain?: boolean; pauseReason?: unknown };
    const autoDrain = payload.autoDrain ?? true;
    // A hold restored after a restart carries its saved reason; a live setAutoDrain is `manual`.
    const pauseReason =
      payload.pauseReason === "stopped" || payload.pauseReason === "error"
        ? payload.pauseReason
        : ("manual" as const);
    if (
      this.snapshot.queue.autoDrain === autoDrain &&
      (autoDrain || this.snapshot.queue.pauseReason === pauseReason)
    ) {
      return [];
    }
    const queue = { ...this.snapshot.queue, autoDrain };
    if (autoDrain) {
      delete queue.pauseReason;
    } else {
      queue.pauseReason = pauseReason;
    }
    return [
      {
        op: "state.updated",
        patch: this.queuePatch(queue),
      },
    ];
  }

  // setFollowupMode: config.followupMode to turn. followupMode is running when
  // enqueue vs guide Authorization of the Router ( computeInputRouting)→ Changed config Synchronize the recount A The area.
  // Connectors for this task (specs/composer-controls.md): config.disabledMcpServers follows the
  // runtime's set; absent when no server is off.
  // Switching agents in a task (specs/external-agents.md): config.externalAgent follows the runtime.
  protected override onExternalAgentChanged(event: SessionEvent): ConversationDelta[] {
    const next = (event.payload as { externalAgent?: unknown }).externalAgent as
      | {
          executionRole?: unknown;
          id?: unknown;
          title?: unknown;
          worktree?: { path?: unknown; branch?: unknown };
          idleCompactionMode?: unknown;
          lastPromptAt?: unknown;
          lastTurnEndedAt?: unknown;
          compactionHandledForPromptAt?: unknown;
          bindingGeneration?: unknown;
          commands?: unknown;
          options?: unknown;
          selectedOptions?: unknown;
        }
      | null
      | undefined;
    const { externalAgent: current, ...rest } = this.snapshot.config;
    if (!next || typeof next.id !== "string" || typeof next.title !== "string") {
      return current ? [{ op: "state.updated", patch: { config: rest } }] : [];
    }
    const bindingGeneration =
      typeof next.bindingGeneration === "number" &&
      Number.isInteger(next.bindingGeneration) &&
      next.bindingGeneration >= 0
        ? next.bindingGeneration
        : undefined;
    // An older binding event has no commands field. Replaying one must not erase commands already
    // announced under the same generation; a new generation without commands clears them.
    const hasCommands = Array.isArray(next.commands);
    const commands = projectedExternalAgentCommands(next.commands);
    const preserveCommands =
      !hasCommands &&
      (bindingGeneration === undefined || bindingGeneration === current?.bindingGeneration);
    const nextOptions = projectedExternalAgentOptions(next.options);
    const nextSelected = projectedSelectedOptions(next.selectedOptions);
    const sameGeneration = bindingGeneration === undefined || bindingGeneration === current?.bindingGeneration;
    const options = nextOptions ?? (sameGeneration ? current?.options : undefined);
    const selectedOptions = nextSelected ?? (sameGeneration ? current?.selectedOptions : undefined);
    const worktree =
      next.worktree && typeof next.worktree.path === "string" && typeof next.worktree.branch === "string"
        ? { path: next.worktree.path, branch: next.worktree.branch }
        : undefined;
    const idleCompactionMode: ExternalAgentIdleCompactionMode | undefined =
      next.idleCompactionMode === "when-you-return" ||
      next.idleCompactionMode === "before-cache-expires" ||
      next.idleCompactionMode === "never"
        ? next.idleCompactionMode
        : undefined;
    const lastPromptAt =
      typeof next.lastPromptAt === "number" && Number.isFinite(next.lastPromptAt) ? next.lastPromptAt : undefined;
    const lastTurnEndedAt =
      typeof next.lastTurnEndedAt === "number" && Number.isFinite(next.lastTurnEndedAt)
        ? next.lastTurnEndedAt
        : undefined;
    const compactionHandledForPromptAt =
      typeof next.compactionHandledForPromptAt === "number" &&
      Number.isFinite(next.compactionHandledForPromptAt)
        ? next.compactionHandledForPromptAt
        : undefined;
    const executionRole: "text-only" | "read-only" | undefined =
      next.executionRole === "text-only" || next.executionRole === "read-only"
        ? next.executionRole
        : undefined;
    if (
      current?.id === next.id &&
      current.executionRole === executionRole &&
      current.worktree?.path === worktree?.path &&
      current.idleCompactionMode === idleCompactionMode &&
      current.lastPromptAt === lastPromptAt &&
      current.lastTurnEndedAt === lastTurnEndedAt &&
      current.compactionHandledForPromptAt === compactionHandledForPromptAt &&
      current.bindingGeneration === bindingGeneration &&
      (hasCommands ? sameProjectedCommands(current.commands, commands) : true) &&
      JSON.stringify(current.options ?? null) === JSON.stringify(options ?? null) &&
      JSON.stringify(current.selectedOptions ?? null) === JSON.stringify(selectedOptions ?? null)
    ) return [];
    const externalAgent = {
      ...(executionRole ? { executionRole } : {}),
      id: next.id,
      title: next.title,
      ...(worktree ? { worktree } : {}),
      ...(idleCompactionMode ? { idleCompactionMode } : {}),
      ...(lastPromptAt ? { lastPromptAt } : {}),
      ...(lastTurnEndedAt ? { lastTurnEndedAt } : {}),
      ...(compactionHandledForPromptAt ? { compactionHandledForPromptAt } : {}),
      ...(bindingGeneration !== undefined ? { bindingGeneration } : {}),
      ...(hasCommands
        ? { commands }
        : preserveCommands && current?.commands
          ? { commands: current.commands }
          : {}),
      ...(options ? { options } : {}),
      ...(selectedOptions ? { selectedOptions } : {}),
    };
    return [{ op: "state.updated", patch: { config: { ...rest, externalAgent } } }];
  }

  /**
   * A live catalog announcement from the current binding. A different agent id or an older
   * binding generation is a stale event and never changes the composer (row 3096).
   */
  protected override onExternalAgentCommandsChanged(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as {
      agentId?: unknown;
      bindingGeneration?: unknown;
      commands?: unknown;
      options?: unknown;
      selectedOptions?: unknown;
    };
    const current = this.snapshot.config.externalAgent;
    if (!current || typeof payload.agentId !== "string" || current.id !== payload.agentId) return [];
    if (
      typeof payload.bindingGeneration !== "number" ||
      !Number.isInteger(payload.bindingGeneration) ||
      payload.bindingGeneration !== current.bindingGeneration
    ) return [];
    const commands = projectedExternalAgentCommands(payload.commands);
    const options = projectedExternalAgentOptions(payload.options);
    const selectedOptions = projectedSelectedOptions(payload.selectedOptions);
    if (
      sameProjectedCommands(current.commands, commands) &&
      (options === undefined || JSON.stringify(current.options ?? null) === JSON.stringify(options)) &&
      (selectedOptions === undefined || JSON.stringify(current.selectedOptions ?? null) === JSON.stringify(selectedOptions))
    ) return [];
    return [{
      op: "state.updated",
      patch: {
        config: {
          ...this.snapshot.config,
          externalAgent: { ...current, commands, ...(options ? { options } : {}), ...(selectedOptions ? { selectedOptions } : {}) },
        },
      },
    }];
  }

  // The task's current AI (specs/multi-ai-chat.md): the runtime publishes it only when it changes.
  protected override onAiChanged(event: SessionEvent): ConversationDelta[] {
    const parsed = sessionAiSchema.safeParse(event.payload);
    if (!parsed.success) return [];
    return [{ op: "state.updated", patch: { config: { ...this.snapshot.config, ai: parsed.data } } }];
  }

  protected override onTaskMcpServersChanged(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as { disabledServers?: unknown };
    const disabled = Array.isArray(payload.disabledServers)
      ? payload.disabledServers.filter((name): name is string => typeof name === "string")
      : [];
    const current = this.snapshot.config.disabledMcpServers ?? [];
    if (current.length === disabled.length && current.every((name, index) => name === disabled[index])) {
      return [];
    }
    const { disabledMcpServers: _previous, ...rest } = this.snapshot.config;
    const nextConfig: ConversationSnapshot["config"] =
      disabled.length > 0 ? { ...rest, disabledMcpServers: disabled } : rest;
    return [{ op: "state.updated", patch: { config: nextConfig } }];
  }

  protected override onFollowupModeChanged(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as { mode?: "queue" | "guide" };
    const mode: "queue" | "guide" = payload.mode === "guide" ? "guide" : "queue";
    if (this.snapshot.config.followupMode === mode) return [];
    const nextConfig: ConversationSnapshot["config"] = {
      ...this.snapshot.config,
      followupMode: mode,
    };
    const context = this.deriveContext({});
    return [
      {
        op: "state.updated",
        patch: {
          config: nextConfig,
          availability: computeAvailability(context),
          inputRouting: computeInputRouting(context, mode),
        },
      },
    ];
  }

  /**
   * switchCollaborationMode: SessionModeChanged → config.mode.
   * The source of the incident covers the command page ( source=command)and plan The road ( enterPlanMode/exitPlanMode,
   * source=tool) — the two routes share this project, UI the module selector can therefore also follow the tool-driven module switch.
   */
  protected override onSessionModeChanged(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as {
      mode?: string;
      planEnabled?: boolean;
      source?: string;
      toolCallId?: string;
      permissionGrant?: { interactionId: string; queueItemIds: string[] };
    };
    const mode = typeof payload.mode === "string" ? payload.mode : "";
    // The journal incident mode the seed is no longer covered (equivalent) return it also touches — the journal has authority).
    if (mode) this.configModeTouchedByEvent = true;
    if (!mode) return [];
    const planEnabled = payload.planEnabled ?? mode === "plan";
    const planTransition =
      payload.source === "tool" && payload.toolCallId
        ? { toolCallId: payload.toolCallId, planEnabled }
        : this.snapshot.config.planTransition;
    if (
      this.snapshot.config.mode === mode &&
      this.snapshot.config.planEnabled === planEnabled &&
      planTransition === this.snapshot.config.planTransition &&
      !payload.permissionGrant
    )
      return [];
    return [
      {
        op: "state.updated",
        patch: {
          ...(payload.permissionGrant
            ? this.queuePatch({
                ...this.snapshot.queue,
                items: this.snapshot.queue.items.map((item) =>
                  payload.permissionGrant!.queueItemIds.includes(item.queueItemId)
                    ? { ...item, mode: "yolo" as const }
                    : item,
                ),
              })
            : {}),
          // The grant marker describes only the mode change that granted Full access; any later
          // mode change drops it so a stale grant can never move a client draft back to Full access.
          config: {
            ...withoutPermissionGrant(this.snapshot.config),
            mode,
            planEnabled,
            planTransition,
            ...(payload.permissionGrant
              ? { permissionGrant: { interactionId: payload.permissionGrant.interactionId } }
              : {}),
          },
        },
      },
    ];
  }
}
