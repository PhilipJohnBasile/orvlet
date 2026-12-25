// Reads of the stored routing settings the ACP server hands to every session it opens (specs/acp.md),
// and the SDK's in-code agents as subagent profiles.
import type { AgentProfile } from "@orvlet/core";
import type {
  PredictiveOutcomeHistory,
  PredictiveOutcomeRecord,
  PredictiveRoutingSetting,
} from "@orvlet/shared/predictive-routing";
import type { ModelRoleDefaults } from "@orvlet/shared/model-selection";
import type { EscalationRuntimePort } from "@orvlet/shared/escalation-classifier";
import { createEscalationRuntimePort, createEscalationStore, defaultEscalationDir } from "@orvlet/shared/escalation-classifier-node";
import { withRuntimeQualificationRegistry } from "@orvlet/shared/qualification-receipt-node";
import type { AcpInlineAgent } from "./inline-config.js";
import type { ModelSelection } from "@orvlet/contracts";
import { completeNewModelSelection } from "@orvlet/provider";

export async function readPredictiveRouting(
  repository: {
    readPredictiveRouting(): Promise<PredictiveRoutingSetting | undefined>;
    readPredictiveOutcomeHistory(): Promise<PredictiveOutcomeHistory>;
    recordPredictiveOutcome(record: PredictiveOutcomeRecord): Promise<unknown>;
  },
  env: NodeJS.ProcessEnv,
): Promise<{
  predictiveRouting?: PredictiveRoutingSetting;
  predictiveOutcomeHistory?: PredictiveOutcomeHistory;
  predictiveOutcomeRecorder?: (record: PredictiveOutcomeRecord) => Promise<void>;
  escalationClassifier?: EscalationRuntimePort;
}> {
  try {
    // Runtime qualification receipts (row 1595) merge in only when the setting is on, as in
    // the protocol server; invalid or stale receipts contribute nothing.
    const predictiveRouting = await withRuntimeQualificationRegistry(
      await repository.readPredictiveRouting(),
      { env },
    );
    if (!predictiveRouting?.enabled) return predictiveRouting ? { predictiveRouting } : {};
    // Outcome history (row 1595) reads only when the setting is on, as in the protocol server.
    return {
      predictiveRouting,
      predictiveOutcomeHistory: await repository.readPredictiveOutcomeHistory(),
      predictiveOutcomeRecorder: async (record) => {
        await repository.recordPredictiveOutcome(record);
      },
      // Row 1717: the local decision log and classifier, only while the setting is on.
      escalationClassifier: createEscalationRuntimePort(createEscalationStore(defaultEscalationDir(env ?? process.env))),
    };
  } catch {
    // Unreadable settings keep predictive routing off, as in the protocol server.
    return {};
  }
}

export async function readRoleDefaults(repository: {
  readRoleDefaults(): Promise<ModelRoleDefaults>;
}): Promise<ModelRoleDefaults | undefined> {
  try {
    const defaults = await repository.readRoleDefaults();
    return Object.keys(defaults).length > 0 ? defaults : undefined;
  } catch {
    // Unreadable role defaults keep the session model, as in the protocol server.
    return undefined;
  }
}

/** An in-code SDK agent as a subagent profile (specs/sdk-inline-skills.md); checked beforehand. */
export function inlineAgentProfile(
  agent: AcpInlineAgent,
  registry: Parameters<typeof completeModelFlag>[1],
): AgentProfile {
  return {
    name: agent.name,
    description: agent.description,
    systemPrompt: agent.prompt,
    source: "sdk",
    ...(agent.model
      ? { modelSelection: completeModelFlag(parseAcpModelFlag(agent.model), registry) }
      : {}),
    ...(agent.tools ? { tools: agent.tools } : {}),
    ...(Array.isArray(agent.skills) ? { skills: agent.skills } : {}),
    ...(agent.skills === "none" ? { skillInheritance: "none" as const } : {}),
    ...(agent.skipInstructions === true ? { injectAgentsMd: false } : {}),
  };
}

export function parseAcpModelFlag(value: string): ModelSelection {
  const index = value.indexOf("/");
  const providerId = index > 0 ? value.slice(0, index).trim() : "";
  const modelId = index > 0 ? value.slice(index + 1).trim() : "";
  if (!providerId || !modelId)
    throw new Error(`--model must be <provider>/<model> (received: ${value}).`);
  return { providerId, modelId };
}

/**
 * A `--model` selection must exist in the registry. Like a model the user picks in the model menu,
 * it gets the model's highest reasoning level (`completeNewModelSelection`).
 */
export function completeModelFlag(
  requested: ModelSelection,
  registry: {
    getModel(providerId: string, modelId: string): unknown;
    getSnapshot(): { registry: Parameters<typeof completeNewModelSelection>[0] } | null | undefined;
  },
): ModelSelection {
  const name = `${requested.providerId}/${requested.modelId}`;
  const view = registry.getSnapshot()?.registry;
  const completed =
    registry.getModel(requested.providerId, requested.modelId) && view
      ? completeNewModelSelection(view, requested)
      : undefined;
  if (!completed) throw new Error(`The model ${name} is not configured in Orvlet.`);
  return completed;
}
