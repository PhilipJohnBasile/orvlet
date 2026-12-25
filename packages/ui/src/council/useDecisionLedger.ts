// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Hook for workspace Decision Ledger entries & installed local external agents in Council.
import { useEffect, useState } from "react";
import type { DecisionLedgerEntry } from "@orvlet/shared/model-comparisons";
import type { IExternalAgentService, IModelComparisonService } from "@orvlet/services";
import type { CrossLabModelChoice } from "./CrossLabSetupSection.js";

export function useDecisionLedger(
  service: IModelComparisonService | null,
  workspacePath: string,
  workspaceIdentity?: string,
  disabled = false,
): DecisionLedgerEntry[] {
  const [entries, setEntries] = useState<DecisionLedgerEntry[]>([]);

  useEffect(() => {
    if (!service || disabled || !workspacePath || typeof service.listDecisions !== "function") {
      setEntries([]);
      return;
    }
    let live = true;
    const ref = { workspacePath, ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}) };
    const refresh = async () => {
      try {
        const list = await service.listDecisions(ref);
        if (live) setEntries(list);
      } catch {
        if (live) setEntries([]);
      }
    };
    const sub = typeof service.onDidChangeDecisionLedger === "function"
      ? service.onDidChangeDecisionLedger(() => { void refresh(); })
      : { dispose() {} };
    void refresh();
    return () => {
      live = false;
      sub.dispose();
    };
  }, [service, workspacePath, workspaceIdentity, disabled]);

  return entries;
}

export function useExternalAgentCouncilChoices(
  externalAgentService: IExternalAgentService | undefined,
  disabled = false,
): CrossLabModelChoice[] {
  const [agentChoices, setAgentChoices] = useState<CrossLabModelChoice[]>([]);

  useEffect(() => {
    if (!externalAgentService || disabled) {
      setAgentChoices([]);
      return;
    }
    let live = true;
    void externalAgentService
      .listAgents()
      .then((result) => {
        if (!live) return;
        const choices: CrossLabModelChoice[] = result.agents
          .filter((agent) => agent.installed && !agent.disabled && !agent.blockedReason)
          .map((agent) => ({
            id: `external-agent/${agent.id}`,
            label: `${agent.title} (CLI agent)`,
            providerId: "external-agent",
            local: true,
            isExternalAgent: true,
            readOnlySupported: agent.protocol === "cursor-local",
            readOnlyBlockedReason:
              agent.protocol === "cursor-local"
                ? undefined
                : "This CLI agent cannot enforce read-only isolation yet.",
          }));
        setAgentChoices(choices);
      })
      .catch(() => {
        if (live) setAgentChoices([]);
      });
    return () => {
      live = false;
    };
  }, [externalAgentService, disabled]);

  return agentChoices;
}
