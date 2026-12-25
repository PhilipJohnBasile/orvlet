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
import { mergeHookRunResult, processHookOutput } from "./output.js";
import { sanitizeHookDisplayText } from "./display-metadata.js";
import {
  matchesAnyHookMatcher,
  readHookErrorMessage,
  resolveHookDescriptor,
  resolveHookFailureOutcome,
  resolveHookRunAdmission,
  verifyHookBeforeDispatch,
} from "./runner-helpers.js";
import type {
  HookRegistration,
  HookCallbackResult,
  HookRunOptions,
  HookRunResult,
  HookRunner,
  HookRunnerOptions,
} from "./types.js";
import { runBackgroundHook } from "./runner-background.js";
import { runCallbackWithTimeout } from "./runner-callback.js";
import { createHookBlockOutput } from "./configured-runner-callback.js";
import {
  applyToolOutputReplacementPolicy,
  applyMcpOutputReplacementPolicy,
  unwrapHookCallbackResult,
  sanitizeHookDiagnostics,
} from "./runner-output-policy.js";

export class InMemoryHookRunner implements HookRunner {
  private readonly defaultTimeoutMs: number;
  private readonly emitEvent?: (event: SessionEvent) => Promise<void>;
  private readonly hooks: HookRegistration[];
  private readonly logger?: Logger;

  constructor(options: HookRunnerOptions = {}) {
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 60000;
    this.emitEvent = options.emitEvent;
    this.hooks = [...(options.hooks ?? [])];
    this.logger = options.logger;
  }

  register(hook: HookRegistration): void {
    this.hooks.push(hook);
  }

  matchersFor(event: HookInput["hookEventName"]): string[] {
    return this.hooks.filter((hook) => hook.event === event).map((hook) => hook.matcher ?? "");
  }

  async run(input: HookInput, options: HookRunOptions = {}): Promise<HookRunResult> {
    const matchingHooks = this.hooks.filter(
      (hook) => hook.event === input.hookEventName && matchesAnyHookMatcher(options, hook.matcher),
    );
    const result: HookRunResult = {
      additionalContexts: [],
    };
    const hookInvocationId = crypto.randomUUID();

    // A hook with skipLifecycle does not count toward the client's pending completion hookCount.
    // Fix: first analyze the admission of all matchingHooks, then the skipLifecycle participant list.
    // Then recalculate clientVisibleHookCount to ensure hookCount === the actual number of incident hooks.
    //
    // Note: the admission result here is used only for skipLifecycle removal and hookCount calculation —
    // Both depend on the stability of the `configuration is activated` property. The authorization decision must not be made in this phase.
    // Cache: when one event matches multiple hooks, prioritize hooks that occur during operation.
    // revoke / policy strengthened / trust store reload must take effect immediately for hooks that have not yet started,
    // resolveHookRunAdmission is called again before each round's actual hook dispatch.
    const participatingHooks: { hook: HookRegistration }[] = [];
    for (const hook of matchingHooks) {
      const admission = resolveHookRunAdmission(hook, input, this.logger);
      if (admission.skipLifecycle) continue;
      participatingHooks.push({ hook });
    }

    const clientVisibleHookCount = participatingHooks.filter(
      ({ hook }) => resolveHookDescriptor(hook, this.defaultTimeoutMs, input).clientVisible,
    ).length;
    let clientVisibleHookIndex = 0;

    for (const [runtimeIndex, { hook }] of participatingHooks.entries()) {
      const descriptor = resolveHookDescriptor(hook, this.defaultTimeoutMs, input);
      const hookIndex = descriptor.clientVisible ? clientVisibleHookIndex++ : runtimeIndex;
      const hookRunId = crypto.randomUUID();
      const startedAt = Date.now();
      // Re-analyze the authorization decision before dispatch. Pre-scan results may be stale — the pre-order hook
      // If the user revokes during execution, or a manager tightens policy or the trust store is reloaded, it will change
      // The conclusion: security revision values are re-examined at the execution boundary; authorization decisions cannot be cached.
      let admission = resolveHookRunAdmission(hook, input, this.logger);
      if (admission.allowed && hook.verifyBeforeDispatch) {
        // Re-verify direct entry script integrity before spawn, then re-check admission in case
        // trust was revoked or policy tightened while reading the script.
        admission = await verifyHookBeforeDispatch(
          hook,
          input,
          hook.timeoutMs ?? this.defaultTimeoutMs,
          options.signal,
          this.logger,
        );
        if (admission.allowed) {
          admission = resolveHookRunAdmission(hook, input, this.logger);
        }
      }
      if (!admission.allowed) {
        await this.emitHookEvent(
          SessionEventType.HookRunBlocked,
          input,
          hookInvocationId,
          hookRunId,
          hookIndex,
          clientVisibleHookCount,
          hook,
          descriptor,
          startedAt,
          {
            durationMs: 0,
            errorCode: admission.reasonCode,
            outcome: HookOutcome.Blocked,
            ...(admission.reasonCode
              ? { blockReason: sanitizeHookDisplayText(admission.reasonCode) }
              : {}),
          },
        );
        continue;
      }
      await this.emitHookEvent(
        SessionEventType.HookRunStarted,
        input,
        hookInvocationId,
        hookRunId,
        hookIndex,
        clientVisibleHookCount,
        hook,
        descriptor,
        startedAt,
      );

      if (hook.async) {
        // The async command lifecycle is independent of the current turn; its output must not be rolled back into changes to actions that have already been carried out.
        void this.runBackgroundHook({
          clientVisibleHookCount,
          descriptor,
          hook,
          hookIndex,
          hookInvocationId,
          hookRunId,
          input,
          parentSignal: options.signal,
          offeredToolNames: options.offeredToolNames,
          runtimeIndex,
          startedAt,
        }).catch((error) => {
          this.logger?.warn("Async hook lifecycle reporting failed", {
            ...traceContextToLogContext({
              traceId: input.traceId,
              sessionId: input.sessionId,
              turnId: input.turnId,
            }),
            error: error instanceof Error ? error.message : String(error),
            event: "hook.run.async_reporting_failed",
            hookEventName: input.hookEventName,
            hookIndex,
            module: "core.hooks",
            source: hook.source,
          });
        });
        continue;
      }

      try {
        const callbackResult = await this.runCallbackWithTimeout(
          hook,
          input,
          runtimeIndex,
          options.signal,
          options.offeredToolNames,
        );
        const { output, diagnostics } = unwrapHookCallbackResult(callbackResult);
        const durationMs = Date.now() - startedAt;
        const processed = processHookOutput(input.hookEventName, output);
        applyMcpOutputReplacementPolicy(processed, hook, this.logger);
        applyToolOutputReplacementPolicy(processed, hook, this.logger);
        mergeHookRunResult(result, processed);
        const blocked =
          processed.permissionBehavior === "deny" ||
          processed.permissionRequestResult?.behavior === "deny" ||
          processed.preventContinuation ||
          processed.blockRequested;
        // The blocking cause must enter the permanent projection with the end-event; it will only be in the TurnResult/tooltip.
        // If recovery or restoration on the mobile end is lost, the user cannot clearly determine which Hook request was stopped.
        const blockReason = blocked
          ? sanitizeHookDisplayText(
              processed.stopReason ??
                processed.hookPermissionDecisionReason ??
                (processed.permissionRequestResult?.behavior === "deny"
                  ? processed.permissionRequestResult.message
                  : undefined) ??
                "Hook blocked execution",
            )
          : undefined;
        const safeDiagnostics = blocked ? sanitizeHookDiagnostics(diagnostics) : undefined;

        await this.emitHookEvent(
          blocked ? SessionEventType.HookRunBlocked : SessionEventType.HookRunCompleted,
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
            outcome: blocked ? HookOutcome.Blocked : HookOutcome.Success,
            ...(blockReason ? { blockReason } : {}),
            ...(safeDiagnostics?.errorMessage
              ? { errorMessage: safeDiagnostics.errorMessage }
              : {}),
            ...(safeDiagnostics?.stderrPreview
              ? { stderrPreview: safeDiagnostics.stderrPreview }
              : {}),
            ...(safeDiagnostics?.stdoutPreview
              ? { stdoutPreview: safeDiagnostics.stdoutPreview }
              : {}),
          },
        );
      } catch (error) {
        const durationMs = Date.now() - startedAt;
        const outcome = resolveHookFailureOutcome(error);
        const errorMessage = sanitizeHookDisplayText(readHookErrorMessage(error));
        // Fail-closed hooks (specs/hooks.md): a hook set to block on failure blocks the action
        // like exit code 2. A run the user cancelled is not a hook failure.
        if (
          hook.onFailure === "block" &&
          outcome !== HookOutcome.Cancelled &&
          FAIL_CLOSED_HOOK_EVENTS.has(input.hookEventName)
        ) {
          const blockReason = sanitizeHookDisplayText(
            describeFailClosedHook(descriptor, hook, outcome, errorMessage),
          );
          const processed = processHookOutput(
            input.hookEventName,
            createHookBlockOutput(input.hookEventName, blockReason),
          );
          mergeHookRunResult(result, processed);
          await this.emitHookEvent(
            SessionEventType.HookRunBlocked,
            input,
            hookInvocationId,
            hookRunId,
            hookIndex,
            clientVisibleHookCount,
            hook,
            descriptor,
            startedAt,
            {
              blockReason,
              durationMs,
              errorCode: isCoreError(error) ? error.code : "hook_failed_closed",
              errorMessage,
              outcome: HookOutcome.Blocked,
              stderrPreview: errorMessage,
            },
          );
          this.logger?.warn("Hook failed and blocked the action (onFailure: block)", {
            ...traceContextToLogContext({
              traceId: input.traceId,
              sessionId: input.sessionId,
              turnId: input.turnId,
            }),
            durationMs,
            event: "hook.run.failed_closed",
            hookEventName: input.hookEventName,
            hookIndex,
            matcher: hook.matcher,
            module: "core.hooks",
            outcome,
            source: hook.source,
          });
          continue;
        }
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

        this.logger?.warn("Hook execution failed", {
          ...traceContextToLogContext({
            traceId: input.traceId,
            sessionId: input.sessionId,
            turnId: input.turnId,
          }),
          durationMs,
          event: "hook.run.failed",
          hookEventName: input.hookEventName,
          hookIndex,
          matcher: hook.matcher,
          module: "core.hooks",
          source: hook.source,
        });
      }
    }

    return result;
  }

  private runBackgroundHook(options: Parameters<typeof runBackgroundHook>[0]): Promise<void> {
    return runBackgroundHook.call({
      runCallbackWithTimeout: this.runCallbackWithTimeout.bind(this),
      emitHookEvent: this.emitHookEvent.bind(this),
      logger: this.logger,
    }, options);
  }

  private runCallbackWithTimeout(hook: HookRegistration, input: HookInput, hookIndex: number, parentSignal?: AbortSignal, offeredToolNames?: ReadonlySet<string>): Promise<HookJSONOutput | HookCallbackResult | void> {
    return runCallbackWithTimeout(this.defaultTimeoutMs, hook, input, hookIndex, parentSignal, offeredToolNames);
  }

  private async emitHookEvent(
    type: SessionEventType,
    input: HookInput,
    hookInvocationId: string,
    hookRunId: string,
    hookIndex: number,
    hookCount: number,
    hook: HookRegistration,
    descriptor: HookExecutionDescriptor,
    startedAt: number,
    extra: Partial<SessionEvent["payload"] & Record<string, unknown>> = {},
  ): Promise<void> {
    if (!this.emitEvent) return;
    await this.emitEvent({
      id: crypto.randomUUID() as any,
      sessionId: input.sessionId,
      turnId: input.turnId,
      type,
      timestamp: type === SessionEventType.HookRunStarted ? new Date(startedAt) : new Date(),
      traceId: input.traceId,
      sequenceNumber: 0,
      payload: {
        agentName: input.agentName,
        descriptor,
        hookEventName: input.hookEventName,
        hookIndex,
        hookCount,
        hookInvocationId,
        hookRunId,
        hookSource: hook.source,
        matcher: hook.matcher,
        requestId: "requestId" in input ? input.requestId : undefined,
        startedAt,
        toolCallId: "toolCallId" in input ? input.toolCallId : undefined,
        toolName: "toolName" in input ? input.toolName : undefined,
        ...extra,
      },
    });
  }
}

/**
 * Events whose hooks gate an action. A failure elsewhere (observing events, Stop, whose block
 * would keep the turn running, PostToolUse after the tool ran) is never turned into a block.
 */
const FAIL_CLOSED_HOOK_EVENTS: ReadonlySet<string> = new Set([
  "PreToolUse",
  "PermissionRequest",
  "UserPromptSubmit",
  "PreModelSwitch",
]);

/** "Hook <name> timed out and is set to block on failure: <message>". */
function describeFailClosedHook(
  descriptor: HookExecutionDescriptor,
  hook: HookRegistration,
  outcome: HookOutcome,
  errorMessage: string,
): string {
  const name = descriptor.statusMessage?.trim() || descriptor.commandDisplay?.trim() || hook.source || "hook";
  const what = outcome === HookOutcome.TimedOut ? "timed out" : "failed";
  return `Hook "${name}" ${what} and is set to block on failure${errorMessage ? `: ${errorMessage}` : ""}`;
}

export function createInMemoryHookRunner(options?: HookRunnerOptions): InMemoryHookRunner {
  return new InMemoryHookRunner(options);
}
