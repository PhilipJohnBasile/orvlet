// Hooks the embedding program registers with the SDK (specs/sdk-host-control.md, row 1758). The
// functions live in the SDK's process: the agent registers one hook per declaration, and each run of
// it asks the client (`_orvlet/hook/invoke`) for the hook's answer. The answer is ordinary hook
// output, so allow, deny, defer, an edited input, extra context and a replaced tool result all use
// the runtime's own hook rules; user, project and managed hooks keep running under theirs.
import { z } from "zod";
import { HookEventName, HookJSONOutputSchema, type HookJSONOutput } from "@orvlet/contracts";
import type { HookRegistration } from "@orvlet/core";
import { invalidParams } from "./protocol.js";

export const SDK_HOOK_EVENTS = [
  HookEventName.SessionStart,
  HookEventName.UserPromptSubmit,
  HookEventName.PreToolUse,
  HookEventName.PermissionRequest,
  HookEventName.PostToolUse,
  HookEventName.PostToolUseFailure,
  HookEventName.Stop,
  HookEventName.SubagentStop,
  HookEventName.PreCompact,
  HookEventName.SessionEnd,
  HookEventName.Notification,
] as const;

const sdkHookSchema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u),
    event: z.enum(SDK_HOOK_EVENTS),
    matcher: z.string().min(1).max(256).optional(),
    timeoutMs: z.number().int().min(100).max(600_000).optional(),
    /** A failure of the callback (it threw, timed out, or the client went away) blocks the action. */
    failClosed: z.boolean().optional(),
  })
  .strict();

const sdkHooksSchema = z
  .object({
    hooks: z.array(sdkHookSchema).max(64).optional(),
    /** Stream the lifecycle of every hook run of the session (user, project and SDK hooks) to the client. */
    hookEvents: z.boolean().optional(),
  })
  .passthrough();

export type SdkHookDeclaration = z.infer<typeof sdkHookSchema>;

export interface SdkHookRequest {
  hooks: SdkHookDeclaration[];
  hookEvents: boolean;
}

/** Reads `_meta.orvlet.hooks` and `_meta.orvlet.hookEvents` of `session/new`. */
export function acpSdkHooks(meta: Record<string, unknown> | null | undefined): SdkHookRequest {
  const orvlet = meta?.orvlet;
  if (orvlet === undefined || orvlet === null || typeof orvlet !== "object" || Array.isArray(orvlet))
    return { hooks: [], hookEvents: false };
  const parsed = sdkHooksSchema.safeParse(orvlet);
  if (!parsed.success) throw invalidParams(parsed.error);
  const hooks = parsed.data.hooks ?? [];
  if (new Set(hooks.map((hook) => hook.id)).size !== hooks.length)
    throw invalidParams(new z.ZodError([{ code: "custom", path: ["hooks"], message: "hook ids must be unique" }]));
  return { hooks, hookEvents: parsed.data.hookEvents === true };
}

export type SdkHookInvoker = (call: {
  hookId: string;
  event: string;
  input: unknown;
  signal?: AbortSignal;
}) => Promise<unknown>;

/** One runtime hook registration per declaration; its callback asks the client. */
export function createSdkHookRegistrations(
  declarations: readonly SdkHookDeclaration[],
  invoke: SdkHookInvoker,
): HookRegistration[] {
  return declarations.map((declaration) => ({
    event: declaration.event,
    ...(declaration.matcher ? { matcher: declaration.matcher } : {}),
    source: `sdk.${declaration.id}`,
    sourceKind: "internal" as const,
    ...(declaration.timeoutMs ? { timeoutMs: declaration.timeoutMs } : {}),
    ...(declaration.failClosed ? { onFailure: "block" as const } : {}),
    callback: async (input, context): Promise<HookJSONOutput | void> => {
      const answer = await invoke({
        hookId: declaration.id,
        event: declaration.event,
        input,
        ...(context.signal ? { signal: context.signal } : {}),
      });
      const output = (answer as { output?: unknown } | undefined)?.output;
      if (output === undefined || output === null) return undefined;
      const checked = HookJSONOutputSchema.safeParse(output);
      if (!checked.success) throw new Error(`The SDK hook "${declaration.id}" returned an invalid answer.`);
      return checked.data as HookJSONOutput;
    },
  }));
}
