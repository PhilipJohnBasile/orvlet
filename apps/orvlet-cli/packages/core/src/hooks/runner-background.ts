import {
  HookOutcome,
  SessionEventType,
  isCoreError,
  traceContextToLogContext,
  type HookExecutionDescriptor,
  type HookInput,
  type HookJSONOutput,
  type Logger,
  type SessionEvent,
} from "@orvlet/contracts";
import { sanitizeHookDisplayText } from "./display-metadata.js";
import { readHookErrorMessage, resolveHookFailureOutcome } from "./runner-helpers.js";
import type { HookRegistration, HookCallbackResult } from "./types.js";

export interface BackgroundHookOwner {
  runCallbackWithTimeout: (hook: HookRegistration, input: HookInput, hookIndex: number, parentSignal?: AbortSignal, offeredToolNames?: ReadonlySet<string>) => Promise<HookJSONOutput | HookCallbackResult | void>;
  emitHookEvent: (type: SessionEventType, input: HookInput, hookInvocationId: string, hookRunId: string, hookIndex: number, hookCount: number, hook: HookRegistration, descriptor: HookExecutionDescriptor, startedAt: number, extra?: Partial<SessionEvent["payload"] & Record<string, unknown>>) => Promise<void>;
  logger?: Logger;
}

export async function runBackgroundHook(this: BackgroundHookOwner, options: {
    clientVisibleHookCount: number;
    descriptor: HookExecutionDescriptor;
    hook: HookRegistration;
    hookIndex: number;
    hookInvocationId: string;
    hookRunId: string;
    input: HookInput;
    parentSignal: AbortSignal | undefined;
    offeredToolNames: ReadonlySet<string> | undefined;
    runtimeIndex: number;
    startedAt: number;
  }): Promise<void> {
    const {
      clientVisibleHookCount,
      descriptor,
      hook,
      hookIndex,
      hookInvocationId,
      hookRunId,
      input,
      parentSignal,
      offeredToolNames,
      runtimeIndex,
      startedAt,
    } = options;
    try {
      await this.runCallbackWithTimeout(hook, input, runtimeIndex, parentSignal, offeredToolNames);
      await this.emitHookEvent(
        SessionEventType.HookRunCompleted,
        input,
        hookInvocationId,
        hookRunId,
        hookIndex,
        clientVisibleHookCount,
        hook,
        descriptor,
        startedAt,
        {
          durationMs: Date.now() - startedAt,
          outcome: HookOutcome.Success,
        },
      );
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      const outcome = resolveHookFailureOutcome(error);
      const errorMessage = sanitizeHookDisplayText(readHookErrorMessage(error));
      await this.emitHookEvent(
        SessionEventType.HookRunFailed,
        input,
        hookInvocationId,
        hookRunId,
        hookIndex,
        clientVisibleHookCount,
        hook,
        descriptor,
        startedAt,
        {
          durationMs,
          errorCode: isCoreError(error) ? error.code : undefined,
          errorMessage,
          outcome,
          stderrPreview: errorMessage,
        },
      );
      this.logger?.warn("Async hook execution failed", {
        ...traceContextToLogContext({
          traceId: input.traceId,
          sessionId: input.sessionId,
          turnId: input.turnId,
        }),
        durationMs,
        event: "hook.run.async_failed",
        hookEventName: input.hookEventName,
        hookIndex,
        matcher: hook.matcher,
        module: "core.hooks",
        source: hook.source,
      });
    }
  }
