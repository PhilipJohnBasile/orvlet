// The task's external-agent command projection (specs/external-agent-composer-commands-row3096.md).
// The runtime owns the binding generation and subscribes to the current port's option changes; the
// composer reads the resulting conversation snapshot. No second cache or polling loop is kept.
import type {
  ExternalAgentOption,
  ExternalAgentCommandInfo,
  ExternalAgentCommandsChangedPayload,
  ExternalAgentPort,
} from "@orvlet/contracts";
import { SessionEventType } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";

/** A defensive copy: an adapter's snapshot must not be mutated by a later update. */
export function cloneExternalAgentCommands(
  commands: readonly ExternalAgentCommandInfo[],
): ExternalAgentCommandInfo[] {
  return commands.map((command) => ({
    name: command.name,
    description: command.description,
    ...(command.inputHint ? { inputHint: command.inputHint } : {}),
  }));
}

/** The current commands of a port, or an empty list when its session is closed or malformed. */
export function externalAgentCommandsOf(
  port: ExternalAgentPort | undefined,
): ExternalAgentCommandInfo[] {
  if (!port) return [];
  try {
    return cloneExternalAgentCommands(port.sessionOptions?.()?.commands ?? []);
  } catch {
    return [];
  }
}

/** The options (models, modes, effort) the port reports now; a defensive JSON copy, empty when closed. */
export function externalAgentOptionsOf(port: ExternalAgentPort | undefined): ExternalAgentOption[] {
  if (!port) return [];
  try {
    return JSON.parse(JSON.stringify(port.sessionOptions?.()?.options ?? [])) as ExternalAgentOption[];
  } catch {
    return [];
  }
}

/** The last published options per runtime, to publish only a real change (row 3095). */
const publishedOptions = new WeakMap<object, string>();
export function rememberExternalAgentOptions(runtime: object, options: readonly ExternalAgentOption[]): void {
  publishedOptions.set(runtime, JSON.stringify(options));
}

/** Stable value comparison so an unchanged announcement does not create a second event. */
export function sameExternalAgentCommands(
  left: readonly ExternalAgentCommandInfo[],
  right: readonly ExternalAgentCommandInfo[],
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (a.name !== b.name || a.description !== b.description || (a.inputHint ?? "") !== (b.inputHint ?? "")) {
      return false;
    }
  }
  return true;
}

/** Records the commands a binding publish carries, avoiding an immediate duplicate command event. */
export function rememberExternalAgentCommandsForPublish(
  runtime: AgentRuntimeInternal,
  port: ExternalAgentPort | undefined,
): ExternalAgentCommandInfo[] {
  const commands = externalAgentCommandsOf(port);
  runtime.externalAgentCommandsSnapshot = cloneExternalAgentCommands(commands);
  return commands;
}

/**
 * Subscribes to the current port's announced commands. The listener captures the port and binding
 * generation it belongs to; a callback from a replaced binding is dropped before it can be appended.
 */
export function attachExternalAgentCommandProjection(
  runtime: AgentRuntimeInternal,
  port: ExternalAgentPort,
  bindingGeneration: number,
): void {
  runtime.externalAgentCommandsUnsubscribe?.();
  runtime.externalAgentCommandsUnsubscribe = undefined;
  if (runtime.shuttingDown) return;
  if (runtime.externalAgent !== port || runtime.externalAgentBindingGeneration !== bindingGeneration) return;
  const subscribe = port.subscribeSessionOptions;
  if (typeof subscribe !== "function") return;
  try {
    runtime.externalAgentCommandsUnsubscribe = subscribe.call(port, () => {
      if (
        runtime.externalAgent !== port ||
        runtime.externalAgentBindingGeneration !== bindingGeneration ||
        runtime.shuttingDown
      ) {
        return;
      }
      const next = externalAgentCommandsOf(port);
      const nextOptions = externalAgentOptionsOf(port);
      const optionsChanged = JSON.stringify(nextOptions) !== (publishedOptions.get(runtime) ?? "[]");
      if (sameExternalAgentCommands(next, runtime.externalAgentCommandsSnapshot) && !optionsChanged) return;
      runtime.externalAgentCommandsSnapshot = next;
      rememberExternalAgentOptions(runtime, nextOptions);
      scheduleExternalAgentCommandsPublish(runtime, port, bindingGeneration, next, nextOptions);
    });
  } catch (error) {
    runtime.logger?.warn("External agent command subscription failed", {
      agentId: port.agentId,
      error: error instanceof Error ? error.message : String(error),
      event: "external_agent.commands.subscribe_failed",
      module: "core.runtime",
    });
  }
}

/** Stops observing a port; queued publishes still check the binding generation before appending. */
export function detachExternalAgentCommandProjection(runtime: AgentRuntimeInternal): void {
  runtime.externalAgentCommandsUnsubscribe?.();
  runtime.externalAgentCommandsUnsubscribe = undefined;
}

/** One publication queue for commands and the binding snapshots that carry them. */
export function queueExternalAgentPublication(
  runtime: AgentRuntimeInternal,
  port: ExternalAgentPort | undefined,
  bindingGeneration: number,
  publish: () => Promise<void>,
): Promise<void> {
  const publication = runtime.externalAgentCommandsPublish.catch(() => undefined).then(async () => {
    if (runtime.externalAgent !== port ||
        runtime.externalAgentBindingGeneration !== bindingGeneration || runtime.shuttingDown) return;
    await publish();
  });
  runtime.externalAgentCommandsPublish = publication.catch(() => undefined);
  return publication;
}

function scheduleExternalAgentCommandsPublish(
  runtime: AgentRuntimeInternal,
  port: ExternalAgentPort,
  bindingGeneration: number,
  commands: ExternalAgentCommandInfo[],
  options: ExternalAgentOption[],
): void {
  const snapshot = cloneExternalAgentCommands(commands);
  void queueExternalAgentPublication(runtime, port, bindingGeneration, async () => {
    const payload: ExternalAgentCommandsChangedPayload = {
      agentId: port.agentId,
      title: port.title,
      bindingGeneration,
      commands: snapshot,
      options,
      selectedOptions: { ...port.binding().selectedOptions },
    };
    try {
      await runtime.appendEvent(runtime.createEvent(
        SessionEventType.ExternalAgentCommandsChanged, payload, runtime.rootTraceContext,
      ), runtime.rootTraceContext);
    } catch (error) {
      // Projection is observational; a failed append never fails the running turn.
      runtime.logger?.warn("External agent commands could not be projected", {
        agentId: port.agentId,
        error: error instanceof Error ? error.message : String(error),
        event: "external_agent.commands.publish_failed",
        module: "core.runtime",
      });
    }
  }).catch(() => undefined);
}
