import { isManagedFeatureAllowed } from "@orvlet/shared/managed-requirements";
import { loadAdministratorRequirements } from "@orvlet/shared/managed-requirements-node";
import type { AutomationEventEntry } from "#src/session/automationEventMonitor.js";

export const WEBHOOK_INTAKE_BLOCKED_MESSAGE = "Not allowed by your administrator.";

/** The administrator's `allowWebhookIntake` switch (specs/managed-policy.md, row 3125); read at every sync. */
export async function administratorAllowsWebhookIntake(): Promise<boolean> {
  return isManagedFeatureAllowed((await loadAdministratorRequirements()).requirements, "webhookIntake");
}

/** Every trigger kind that listens on the local intake port: webhook, GitHub webhook, MCP-event delivery. */
function listensOnIntake(item: AutomationEventEntry): boolean {
  const kind = item.automation.eventTrigger?.kind;
  return kind === "webhook" || kind === "github-pull-request-webhook" || kind === "mcp-event";
}

/**
 * The entries the intake listeners may serve. When the administrator turned intake off, entries that
 * listen on it are dropped and reported (so the automation says why); the others pass unchanged.
 */
export async function entriesAllowedOnIntake(
  entries: readonly AutomationEventEntry[],
  allowed: () => Promise<boolean>,
  report: (automationId: string, error: string) => void,
): Promise<readonly AutomationEventEntry[]> {
  if (await allowed()) return entries;
  for (const item of entries) if (listensOnIntake(item)) report(item.automation.automationId, WEBHOOK_INTAKE_BLOCKED_MESSAGE);
  return entries.filter((item) => !listensOnIntake(item));
}
