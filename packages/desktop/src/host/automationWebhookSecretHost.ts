import {
  automationGitHubWebhookCredentialKey,
  type AutomationWebhookSecretRequest,
  type AutomationWebhookSecretResult,
} from "@orvlet/shared/automation-github-webhook";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared/remote-workspace-identity";
import { resolveWorkspaceKey } from "@orvlet/shared/workspace-key";
import type { OrvletAutomation } from "@orvlet/shared/automation-types";

/** The current automation, checked on both sides of keychain access, is the only credential authority. */
export async function resolveAutomationWebhookSecret(request: AutomationWebhookSecretRequest, options: {
  readAutomation(id: string): Promise<OrvletAutomation | null>;
  loadCredential(key: string): Promise<string | null>;
  isAvailable(): boolean;
}): Promise<AutomationWebhookSecretResult> {
  const result: AutomationWebhookSecretResult = { type: "automation-webhook-secret-result", requestId: request.requestId, secret: null };
  try {
    if (!options.isAvailable()) return result;
    const before = await options.readAutomation(request.automationId);
    const trigger = before?.eventTrigger;
    if (!before || !before.enabled || before.lifecycleStatus !== "active" || before.locationKind !== "local" ||
      isRemoteWorkspaceIdentity(before.workspaceIdentity?.trim() || before.workspacePath) ||
      trigger?.kind !== "github-pull-request-webhook" || trigger.secretId !== request.secretId) return result;
    const secret = await options.loadCredential(automationGitHubWebhookCredentialKey(request.secretId));
    if (!options.isAvailable() || !secret || secret.length < 32 || secret.length > 256) return result;
    const after = await options.readAutomation(request.automationId);
    if (!after || !after.enabled || after.lifecycleStatus !== "active" || after.locationKind !== "local" ||
      resolveWorkspaceKey(after) !== resolveWorkspaceKey(before) || after.workspacePath !== before.workspacePath ||
      JSON.stringify(after.eventTrigger) !== JSON.stringify(trigger) || !options.isAvailable()) return result;
    return { ...result, secret };
  } catch { return result; }
}
