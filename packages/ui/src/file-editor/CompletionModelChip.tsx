import { useEffect, useRef, useState } from "react";
import { SlidersHorizontalIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useFileEditorSettings } from "@/lib/fileEditorSettings.js";
import { openCompletionSettings } from "@/lib/completionSettingsNavigation.js";
import {
  formatWispCompletionLabel,
  installedPreferredWispModel,
  resolveInstalledWisp,
} from "@/lib/wispCompletionModel.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";
import type { CompletionStatus } from "./useGhostTextAttachment.js";

export function CompletionModelChip({ status }: { status: CompletionStatus | null }) {
  const service = useOptionalBaseWorkspaceServices()?.providerSettingsService;
  const openSettingsTab = useOptionalTabStore((state) => state.openSettingsTab);
  const { completionModel, aiCompletions } = useFileEditorSettings((state) => state.settings);
  const [busy, setBusy] = useState(false);
  const [selectedMeta, setSelectedMeta] = useState<{ modelId: string; repository?: string | null; path?: string | null } | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    const modelId = completionModel?.modelId;
    if (!aiCompletions || !modelId || !service) return;
    if (selectedMeta?.modelId === modelId) return;
    let active = true;
    void service
      .listOrvletEngineModels()
      .then((models) => {
        if (!active) return;
        const match = models.find((entry) => entry.id === modelId);
        if (match) setSelectedMeta({ modelId, repository: match.repository, path: match.path });
      })
      .catch(() => {});
    return () => { active = false; };
  }, [aiCompletions, completionModel?.modelId, selectedMeta?.modelId, service]);
  const activeMeta = completionModel && selectedMeta?.modelId === completionModel.modelId ? selectedMeta : undefined;
  const label = !aiCompletions ? "Completions off" : !completionModel ? "Chat model"
    : formatWispCompletionLabel(completionModel.modelId, activeMeta);
  const warm = status?.warmCompletion;
  const latency = aiCompletions && warm?.selection === completionModel ? warm?.latencyMs : undefined;
  const action = !aiCompletions ? "Open AI completion settings" : completionModel
    ? "Switch completions to chat model" : "Use installed Nonian or Wisp model or open AI completion settings";
  const switchModel = async () => {
    if (busy) return;
    const settings = useFileEditorSettings.getState();
    if (!aiCompletions) return openCompletionSettings(openSettingsTab);
    if (completionModel) return settings.update({ completionModel: null });
    const stillCurrent = () => mounted.current && useFileEditorSettings.getState().settings === settings.settings;
    setBusy(true);
    let targetLabel = "a Nonian or Wisp model";
    try {
      const installed = service && installedPreferredWispModel(await service.listOrvletEngineModels());
      if (!stillCurrent()) return;
      if (!installed || !service) return openCompletionSettings(openSettingsTab);
      targetLabel = formatWispCompletionLabel(installed.id, installed);
      const next = await resolveInstalledWisp(service, installed);
      if (stillCurrent()) {
        setSelectedMeta({ modelId: next.modelId, repository: installed.repository, path: installed.path });
        settings.update({ completionModel: next });
      }
    } catch {
      if (stillCurrent()) {
        toast(`Could not select ${targetLabel} for completions.`, { variant: "warning" });
        openCompletionSettings(openSettingsTab);
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  return (
    <Button type="button" variant="ghost-muted" size="xs" className="min-w-0 shrink gap-1 px-1.5 text-ui-sm"
      title={action} aria-label={`${label}${latency === undefined ? "" : `, ${Math.round(latency)} ms`}. ${action}`} disabled={busy} onClick={() => void switchModel()}>
      {!aiCompletions ? <SlidersHorizontalIcon className="size-3 shrink-0" aria-hidden="true" /> : null}
      <span className="truncate">{label}</span>
      {latency !== undefined &&
        <span className="shrink-0 tabular-nums">{Math.round(latency)} ms</span>}
    </Button>
  );
}
