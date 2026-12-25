// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Model library → Browse: the fast / deep / comparison model trio (row 2616, specs/model-trio.md).
 * One action downloads the builds this Mac lacks (the Library's own download path) and, for builds
 * already on this Mac, adds them to an Orvlet Engine provider and writes one agent profile per role,
 * so each role is selectable per task from the composer. It never overwrites an existing profile.
 */
import { useState } from "react";
import { Loader2Icon, SparklesIcon } from "lucide-react";
import {
  ORVLET_AGENT_PROVIDER,
  ORVLET_ENGINE_TEMPLATE_ID,
  modelTrioDownloadRequest,
  modelTrioEngineModelId,
  modelTrioProfileConfig,
  planModelTrio,
} from "@orvlet/shared";
import type { OrvletEngineDownload, OrvletEngineModel } from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";
import { useModelProviders } from "@/hooks/useModelProviders.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { discoveredModelFromOrvletEngineModel } from "@/lib/studioJobActivation.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { describe } from "@/settings/local-models/localModelsShared.js";
import { formatBytes } from "./modelLibraryShared.js";

const STATE_LABEL = {
  ready: "On this Mac",
  downloading: "In Downloads",
  missing: "Will download",
  unavailable: "Unavailable",
} as const;

export function ModelTrioCard({
  models,
  downloads,
  memoryTotalBytes,
  onDownloadStarted,
}: {
  models: readonly OrvletEngineModel[];
  downloads: readonly OrvletEngineDownload[];
  memoryTotalBytes: number | undefined;
  onDownloadStarted: () => void;
}) {
  const { providerSettingsService } = useServices();
  const { subagentsService } = useBaseWorkspaceServices();
  const providers = useModelProviders({ workspacePath: "" });
  const [skipped, setSkipped] = useState<ReadonlySet<string>>(new Set());
  const [running, setRunning] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const plan = planModelTrio({
    modelIds: models.map((model) => model.id),
    downloadingRepositories: downloads
      .filter((download) => (download.source ?? "huggingface") === "huggingface" && download.phase !== "completed" && download.phase !== "cancelled")
      .map((download) => download.repository),
    memoryTotalBytes,
  });
  const selected = plan.filter((entry) => !skipped.has(entry.role.role));
  const actionable = selected.some((entry) => entry.state === "missing" || entry.state === "ready");

  const run = async () => {
    setRunning(true);
    setError(null);
    setMessage(null);
    const notes: string[] = [];
    let startedDownloads = 0;
    try {
      for (const entry of selected.filter((item) => item.state === "missing")) {
        await providerSettingsService.startOrvletEngineDownload(modelTrioDownloadRequest(entry.role));
        startedDownloads += 1;
        notes.push(`${entry.role.label}: download started`);
      }
      const ready = selected.filter((item) => item.state === "ready");
      if (ready.length > 0) {
        const existingProvider = providers.modelProviders.find((provider) => provider.templateId === ORVLET_ENGINE_TEMPLATE_ID);
        const providerId = existingProvider?.providerId ?? (await providers.createPersonalProvider({ templateId: ORVLET_ENGINE_TEMPLATE_ID })).providerId;
        const known = new Set(existingProvider?.models.map((model) => model.modelId) ?? []);
        const listed = await subagentsService.list({ workspacePath: "", provider: ORVLET_AGENT_PROVIDER, mode: "settingsUserOnly" });
        const profileNames = new Set(listed.agents.map((agent) => agent.name));
        for (const entry of ready) {
          const modelId = entry.modelId ?? modelTrioEngineModelId(entry.role.repository);
          if (!known.has(modelId)) {
            const matchedEngineModel = models.find((candidate) => candidate.id === modelId && candidate.kind === "chat");
            if (matchedEngineModel) {
              await providers.addDiscoveredModels(providerId, "orvlet-engine", [
                discoveredModelFromOrvletEngineModel(matchedEngineModel),
              ]);
            } else {
              await providers.addPersonalModel(providerId, modelId, {}, true);
            }
          }
          if (profileNames.has(entry.role.profileName)) {
            notes.push(`${entry.role.label}: profile already exists, left unchanged`);
            continue;
          }
          await subagentsService.createAgent({
            config: modelTrioProfileConfig(entry.role, providerId, modelId),
            provider: ORVLET_AGENT_PROVIDER,
            scope: "user",
          });
          notes.push(`${entry.role.label}: profile "${entry.role.profileName}" created`);
        }
      }
      setMessage(notes.join(" · "));
      // Only a started download moves the page to Downloads; otherwise the result stays visible here.
      if (startedDownloads > 0) onDownloadStarted();
    } catch (runError) {
      logger.warn("[ModelLibrary] Setting up the model trio failed", runError);
      setError(describe(runError));
    } finally {
      setRunning(false);
    }
  };

  return (
    <SettingsGroupCard>
      <div className="space-y-2 py-3" data-testid="model-trio-card">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="text-ui-base font-medium text-foreground">Fast, deep and comparison models</div>
            <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
              One action sets up three local roles on the Orvlet Engine, each at its recommended quantization and
              selectable per task as the Fast, Deep or Comparison profile. Builds you do not have are downloaded;
              builds already on this Mac are registered. Existing profiles are never overwritten.
            </p>
            <ul className="space-y-1" data-testid="model-trio-roles">
              {plan.map((entry) => (
                <li
                  key={entry.role.role}
                  className="flex flex-wrap items-center gap-1.5 text-ui-sm"
                  data-testid={`model-trio-role-${entry.role.role}`}
                  data-state={entry.state}
                >
                  <input
                    type="checkbox"
                    aria-label={`Include ${entry.role.label}`}
                    data-testid={`model-trio-include-${entry.role.role}`}
                    checked={!skipped.has(entry.role.role)}
                    disabled={entry.state === "unavailable" || entry.state === "downloading"}
                    onChange={(event) =>
                      setSkipped((previous) => {
                        const next = new Set(previous);
                        if (event.target.checked) next.delete(entry.role.role);
                        else next.add(entry.role.role);
                        return next;
                      })
                    }
                  />
                  <span className="font-medium text-foreground">{entry.role.label}</span>
                  <span className="text-foreground-subtle">{entry.role.description}</span>
                  <Badge variant="outline">{entry.role.quant}</Badge>
                  <Badge variant="outline">{entry.role.license}</Badge>
                  <Badge variant="outline">{formatBytes(entry.role.approxBytes)}</Badge>
                  <Badge variant={entry.state === "ready" ? "default" : "secondary"}>{STATE_LABEL[entry.state]}</Badge>
                  {entry.reason ? <span className="text-foreground-subtle">{entry.reason}</span> : null}
                </li>
              ))}
            </ul>
          </div>
          <Button type="button" size="sm" variant="outline" disabled={!actionable || running} onClick={() => void run()} data-testid="model-trio-setup">
            {running ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : <SparklesIcon aria-hidden="true" />}
            Set up all three
          </Button>
        </div>
        {message ? (
          <p role="status" className="text-ui-sm text-foreground-subtle" data-testid="model-trio-result">
            {message}
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="text-ui-sm text-destructive" data-testid="model-trio-error">
            {error}
          </p>
        ) : null}
      </div>
    </SettingsGroupCard>
  );
}
