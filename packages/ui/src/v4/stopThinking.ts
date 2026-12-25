// Stop thinking eligibility and the call behind it (specs/orvlet-engine-cache-and-reasoning.md,
// "Reasoning control"). Pure: SessionPane passes what it knows about the task.
import { ORVLET_ENGINE_PLACEHOLDER_BASE_URL, ORVLET_ENGINE_TEMPLATE_ID, type EngineReasoningEndResult } from "@orvlet/shared";

interface ProviderLike {
  readonly providerId: string;
  readonly templateId?: string | null;
  readonly config?: { readonly api?: { readonly baseUrl?: string | null } | null };
}

/** Whether the task's model is served by an Orvlet Engine provider (template or placeholder endpoint). */
export function isOrvletEngineProvider(
  providers: readonly ProviderLike[] | undefined,
  providerId: string | undefined,
): boolean {
  if (!providerId || !providers) return false;
  const provider = providers.find((candidate) => candidate.providerId === providerId);
  return (
    provider !== undefined &&
    (provider.templateId === ORVLET_ENGINE_TEMPLATE_ID || provider.config?.api?.baseUrl === ORVLET_ENGINE_PLACEHOLDER_BASE_URL)
  );
}

/**
 * The Stop thinking action for a task, or undefined when it does not apply: no desktop bridge, no
 * saved task, a remote task, or a model that is not on the Orvlet Engine. Read-only panes still get
 * it: a subagent's or workflow actor's live transcript is read-only, and its runaway thinking holds
 * the engine for the whole task. The call only ends that session's own reasoning.
 */
export function stopThinkingAction(input: {
  readonly endEngineReasoning?: (request: { sessionId: string }) => Promise<EngineReasoningEndResult>;
  readonly sessionId: string | null | undefined;
  readonly remote: boolean;
  readonly engineTask: boolean;
}): (() => Promise<string | null>) | undefined {
  const { endEngineReasoning, sessionId } = input;
  if (!endEngineReasoning || !sessionId || input.remote || !input.engineTask) return undefined;
  return async () => {
    const result = await endEngineReasoning({ sessionId });
    return result.ok ? null : result.message;
  };
}
