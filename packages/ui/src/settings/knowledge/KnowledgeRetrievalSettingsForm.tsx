// Settings → Knowledge → Search settings for this project (specs/knowledge-collections.md,
// "Per-project search settings"). The Local Host stores the settings; this form holds a draft.
import { useEffect, useState } from "react";
import type {
  KnowledgeDistanceMetric,
  KnowledgeRetrievalMode,
  KnowledgeRetrievalSettings,
  KnowledgeWorkspaceRef,
} from "@orvlet/shared";
import type { IKnowledgeService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { errorText } from "@/settings/knowledge/useKnowledgeCollections.js";

const MODE_LABELS: Record<KnowledgeRetrievalMode, string> = {
  hybrid: "Keywords and meaning (hybrid)",
  keyword: "Keywords only",
  vector: "Meaning only (vectors)",
};

const METRIC_LABELS: Record<KnowledgeDistanceMetric, string> = {
  cosine: "Cosine similarity",
  dot: "Dot product",
  euclidean: "Euclidean distance",
};

export function KnowledgeRetrievalSettingsForm({
  service,
  workspace,
}: {
  service: IKnowledgeService;
  workspace: KnowledgeWorkspaceRef;
}) {
  const [saved, setSaved] = useState<KnowledgeRetrievalSettings | null>(null);
  const [topN, setTopN] = useState("6");
  const [minimum, setMinimum] = useState("0");
  const [mode, setMode] = useState<KnowledgeRetrievalMode>("hybrid");
  const [metric, setMetric] = useState<KnowledgeDistanceMetric>("cosine");
  const [model, setModel] = useState("");
  const [busy, setBusy] = useState(false);
  const { workspacePath, workspaceIdentity } = workspace;

  useEffect(() => {
    let disposed = false;
    service
      .getRetrievalSettings({ workspace: { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) } })
      .then((settings) => {
        if (disposed) return;
        setSaved(settings);
        setTopN(String(settings.topN));
        setMinimum(String(settings.minSimilarity));
        setMode(settings.mode);
        setMetric(settings.metric);
        setModel(settings.embeddingModel ?? "");
      })
      .catch((error: unknown) => {
        if (!disposed) toast(`Could not read the search settings: ${errorText(error)}`, { variant: "warning" });
      });
    return () => {
      disposed = true;
    };
  }, [service, workspaceIdentity, workspacePath]);

  const topNumber = Number(topN);
  const minimumNumber = Number(minimum);
  const valid = Number.isInteger(topNumber) && topNumber >= 1 && topNumber <= 20 && minimum.trim() !== "" && minimumNumber >= 0 && minimumNumber <= 1;
  const dirty =
    saved !== null &&
    (topNumber !== saved.topN ||
      minimumNumber !== saved.minSimilarity ||
      mode !== saved.mode ||
      metric !== saved.metric ||
      model.trim() !== (saved.embeddingModel ?? ""));

  const save = async () => {
    setBusy(true);
    try {
      setSaved(
        await service.setRetrievalSettings({
          workspace,
          settings: { topN: topNumber, minSimilarity: minimumNumber, mode, metric, ...(model.trim() ? { embeddingModel: model.trim() } : {}) },
        }),
      );
      toast("Search settings saved.");
    } catch (error) {
      toast(`Could not save the search settings: ${errorText(error)}`, { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSubsection
      title="Search settings for this project"
      description="How KnowledgeSearch ranks passages for this project, including collections for all projects."
    >
      <SettingsRow
        label="Results"
        description="Passages returned when the agent does not ask for a number (1–20)."
        control={
          <Input type="number" min={1} max={20} className="w-24" aria-label="Results per search" value={topN} onChange={(event) => setTopN(event.currentTarget.value)} />
        }
      />
      <SettingsRow
        label="Minimum similarity"
        description="Passages less similar to the question than this (0–1) are not ranked by meaning."
        control={
          <Input
            type="number"
            min={0}
            max={1}
            step={0.05}
            className="w-24"
            aria-label="Minimum similarity"
            value={minimum}
            onChange={(event) => setMinimum(event.currentTarget.value)}
          />
        }
      />
      <SettingsRow
        label="Mode"
        description="Keywords only never sends the question to the embeddings provider."
        control={
          <Select value={mode} onValueChange={(value) => setMode(value as KnowledgeRetrievalMode)}>
            <SelectTrigger aria-label="Search mode" className="w-64 min-w-0 justify-between">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(MODE_LABELS) as KnowledgeRetrievalMode[]).map((value) => (
                <SelectItem key={value} value={value}>
                  {MODE_LABELS[value]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      <SettingsRow
        label="Distance metric"
        description="How closeness to the question is measured for ranking by meaning."
        control={
          <Select value={metric} onValueChange={(value) => setMetric(value as KnowledgeDistanceMetric)}>
            <SelectTrigger aria-label="Distance metric" className="w-64 min-w-0 justify-between">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(METRIC_LABELS) as KnowledgeDistanceMetric[]).map((value) => (
                <SelectItem key={value} value={value}>
                  {METRIC_LABELS[value]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      <SettingsRow
        label="Embedding model for this project"
        description="Optional. With an OpenAI-compatible endpoint, this project's collections and questions use this model of the same endpoint; Reindex re-embeds them. Empty uses the app's model. The Orvlet Engine always uses the Model library's encoder."
        control={
          <Input
            className="w-64"
            aria-label="Embedding model for this project"
            placeholder="App's model"
            maxLength={200}
            value={model}
            onChange={(event) => setModel(event.currentTarget.value)}
          />
        }
      />
      <SettingsRow
        label="Save search settings"
        description={valid ? "Applies to the next search." : "Results must be 1–20 and the minimum similarity 0–1."}
        control={
          <Button type="button" disabled={busy || !valid || !dirty} onClick={() => void save()}>
            Save
          </Button>
        }
      />
    </SettingsSubsection>
  );
}
