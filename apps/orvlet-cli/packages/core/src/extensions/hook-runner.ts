// Extension event handlers on top of the session's hook runner (specs/extensions.md, `orvlet.on`).
// Configured hooks run first. Extension handlers then observe the event without being awaited,
// except a `tool_call` handler of an extension the user allowed to intercept tool calls, which runs
// before the tool and may block it or replace its input. Interception never grants a permission.
import { HookEventName, type HookInput } from "@orvlet/contracts";
import type { HookRunOptions, HookRunResult, HookRunner } from "../hooks/types.js";
import {
  EXTENSION_EVENT_HOOKS,
  type ExtensionEventHandlerDefinition,
} from "./types.js";

export function composeExtensionHookRunner(
  base: HookRunner | undefined,
  handlers: readonly ExtensionEventHandlerDefinition[],
): HookRunner | undefined {
  if (handlers.length === 0) return base;
  const byHookEvent = new Map<string, ExtensionEventHandlerDefinition[]>();
  for (const handler of handlers) {
    const hookEvent = EXTENSION_EVENT_HOOKS[handler.event];
    byHookEvent.set(hookEvent, [...(byHookEvent.get(hookEvent) ?? []), handler]);
  }

  const runner: HookRunner & { register?: unknown } = {
    async run(input: HookInput, options?: HookRunOptions): Promise<HookRunResult> {
      const baseResult = base ? await base.run(input, options) : { additionalContexts: [] };
      const result: HookRunResult = { ...baseResult, additionalContexts: [...baseResult.additionalContexts] };
      const eventHandlers = byHookEvent.get(input.hookEventName);
      if (!eventHandlers || eventHandlers.length === 0) return result;

      const blocked = result.permissionBehavior === "deny" || result.preventContinuation === true;
      let payload = toExtensionEventPayload(input, result.updatedInput);
      for (const handler of eventHandlers) {
        const intercepts =
          handler.intercept && input.hookEventName === HookEventName.PreToolUse && !blocked;
        if (!intercepts) {
          // Observers never delay the task; the host catches and records their failures.
          void handler.invoke(clonePayload(payload));
          continue;
        }
        const interception = await handler.invoke(clonePayload(payload), options?.signal);
        if (typeof interception?.block === "string" && interception.block.trim().length > 0) {
          result.permissionBehavior = "deny";
          result.hookPermissionDecisionReason = `Blocked by extension ${handler.extensionId}: ${interception.block.trim()}`;
          break;
        }
        if (isRecord(interception?.input)) {
          result.updatedInput = interception.input;
          payload = toExtensionEventPayload(input, interception.input);
        }
      }
      return result;
    },
  };
  const register = (base as { register?: unknown } | undefined)?.register;
  if (typeof register === "function") runner.register = register.bind(base);
  if (base?.matchersFor) runner.matchersFor = (event) => base.matchersFor!(event);
  return runner;
}

/**
 * The fields a command hook receives on stdin (specs/hooks.md "Input"), as a plain JSON object:
 * Orvlet's camelCase fields plus the snake_case names. No transcript file is written.
 */
export function toExtensionEventPayload(
  input: HookInput,
  updatedToolInput?: unknown,
): Record<string, unknown> {
  const plain = clonePayload(input as unknown as Record<string, unknown>);
  const payload: Record<string, unknown> = {
    ...plain,
    hook_event_name: input.hookEventName,
    session_id: input.sessionId,
    permission_mode: input.mode,
    agent_type: input.agentName,
    ...(input.turnId !== undefined ? { prompt_id: input.turnId } : {}),
  };
  if ("toolName" in input) {
    const toolInput = updatedToolInput !== undefined ? clonePayload(updatedToolInput) : plain.toolInput;
    payload.toolInput = toolInput;
    payload.tool_name = input.toolName;
    payload.tool_input = toolInput;
    payload.tool_use_id = input.toolCallId;
  }
  switch (input.hookEventName) {
    case HookEventName.PostToolUse:
      payload.tool_response = plain.toolResponse;
      break;
    case HookEventName.PostToolUseFailure:
      payload.error = input.error?.message;
      payload.is_interrupt = input.isInterrupt;
      break;
    case HookEventName.Stop:
    case HookEventName.SubagentStop:
      payload.last_assistant_message = input.responseText ?? input.responsePreview;
      payload.stop_hook_active = input.stopHookActive;
      break;
    case HookEventName.PreCompact:
      payload.trigger = input.trigger;
      payload.custom_instructions = input.customInstructions;
      break;
    case HookEventName.SessionEnd:
      payload.reason = input.reason;
      break;
    case HookEventName.Notification:
      payload.message = input.message;
      payload.notification_type = input.notificationType;
      break;
    default:
      break;
  }
  return payload;
}

function clonePayload<T>(value: T): T {
  if (value === undefined) return value;
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    return {} as T;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
