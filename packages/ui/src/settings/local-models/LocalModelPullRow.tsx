import { useState } from "react";
import { DownloadIcon, XIcon } from "lucide-react";
import type { LocalModelPullState, LocalRuntimeStatus } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Progress } from "@/components/ui/progress.js";
import { useServices } from "@/hooks/useServices.js";
import { TECHNICAL_INPUT_ATTRIBUTES } from "@/lib/technicalInputAttributes.js";
import { ModelFitBadge } from "./ModelFitBadge.js";
import { describe, formatBytes, runtimeManagement } from "./localModelsShared.js";

/** What to type and where the model comes from, per runtime. */
const PULL_TEXT: Partial<Record<LocalRuntimeStatus["runtime"], { placeholder: string; hint: string }>> = {
  "lm-studio": {
    placeholder: "Model to download, such as openai/gpt-oss-20b or a Hugging Face URL",
    hint: "LM Studio downloads the model from its catalog or Hugging Face; Orvlet only starts the download and shows its progress. LM Studio's API cannot stop a download.",
  },
  "llama.cpp": {
    placeholder: "Model to download, such as ggml-org/gemma-3-4b-it-GGUF:Q4_K_M",
    hint: "The llama.cpp router downloads the model from Hugging Face into its cache; Orvlet only starts it and shows its progress.",
  },
  "mlx-serve": {
    placeholder: "Model to download, such as qwen3.6:27b or owner/repo",
    hint: "mlx-serve downloads the model from Hugging Face; Orvlet sends nothing else.",
  },
};

/* ---------------------------------------------------------------- pull */

export function LocalModelPullRow({
  runtime,
  pulls,
  memoryTotalBytes,
}: {
  runtime: LocalRuntimeStatus;
  pulls: readonly LocalModelPullState[];
  /** This Mac's memory when the runtime runs on this Mac; a download of known size shows its fit. */
  memoryTotalBytes?: number;
}) {
  const { providerSettingsService } = useServices();
  const text = PULL_TEXT[runtime.runtime];
  const canCancel = runtimeManagement(runtime).cancelPull;
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  const visible = pulls.filter((pull) => pull.state === "running" || !dismissed.has(pull.pullId));

  const start = async () => {
    const model = name.trim();
    if (!model) return;
    setError(null);
    try {
      await providerSettingsService.pullLocalModel({ baseUrl: runtime.baseUrl, model, runtime: runtime.runtime });
      setName("");
    } catch (pullError) {
      setError(describe(pullError));
    }
  };

  return (
    <div className="space-y-3 border-t border-border bg-surface/40 px-4 py-3">
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void start();
        }}
      >
        <Input
          {...TECHNICAL_INPUT_ATTRIBUTES}
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder={text?.placeholder ?? "Model to download, such as llama3.2:3b or qwen3:8b"}
          aria-label="Model to download"
          data-testid="local-model-pull-input"
          className="h-8 flex-1 font-mono text-ui-sm"
        />
        <Button type="submit" size="sm" disabled={!name.trim()} data-testid="local-model-pull-button">
          <DownloadIcon data-icon="inline-start" aria-hidden="true" />
          Pull
        </Button>
      </form>
      <p className="text-ui-xs text-foreground-subtle">
        {text?.hint ??
          "Names come from the Ollama library (ollama.com/library) or Hugging Face as hf.co/owner/repo. Ollama downloads the model; Orvlet sends nothing else."}
      </p>
      {error ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}
      {visible.map((pull) => (
        <PullProgress
          key={pull.pullId}
          pull={pull}
          canCancel={canCancel && pull.cancellable !== false}
          {...(memoryTotalBytes !== undefined ? { memoryTotalBytes } : {})}
          onCancel={() => void providerSettingsService.cancelLocalModelPull(pull.pullId)}
          onDismiss={() => setDismissed((previous) => new Set(previous).add(pull.pullId))}
        />
      ))}
    </div>
  );
}

function PullProgress({
  pull,
  canCancel,
  memoryTotalBytes,
  onCancel,
  onDismiss,
}: {
  pull: LocalModelPullState;
  canCancel: boolean;
  memoryTotalBytes?: number;
  onCancel: () => void;
  onDismiss: () => void;
}) {
  const percent =
    pull.totalBytes && pull.completedBytes !== undefined ? (pull.completedBytes / pull.totalBytes) * 100 : 0;
  const detail =
    pull.state === "failed"
      ? (pull.error ?? "Failed")
      : pull.totalBytes && pull.completedBytes !== undefined && pull.state === "running"
        ? `${pull.status} · ${formatBytes(pull.completedBytes)} of ${formatBytes(pull.totalBytes)} (${Math.floor(percent)}%)`
        : pull.status;
  return (
    <div className="space-y-1.5" data-testid="local-model-pull" data-pull-state={pull.state} data-model-id={pull.model}>
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 truncate text-ui-sm">
          <span className="font-mono text-foreground">{pull.model}</span>
          <span
            className={pull.state === "failed" ? "text-destructive" : "text-foreground-subtle"}
            role={pull.state === "failed" ? "alert" : "status"}
          >
            {" · "}
            {detail}
          </span>
        </span>
        {pull.state === "running" && memoryTotalBytes !== undefined && pull.totalBytes ? (
          <ModelFitBadge fit={{ weightsBytes: pull.totalBytes, totalMemoryBytes: memoryTotalBytes }} />
        ) : null}
        {pull.state === "running" ? (
          canCancel ? (
            <Button type="button" variant="ghost" size="sm" data-testid="local-model-pull-cancel" onClick={onCancel}>
              Cancel
            </Button>
          ) : null
        ) : (
          <Button type="button" variant="ghost" size="icon-sm" aria-label="Dismiss" onClick={onDismiss}>
            <XIcon className="size-4" aria-hidden="true" />
          </Button>
        )}
      </div>
      {pull.state === "running" ? <Progress value={percent} aria-label={`Downloading ${pull.model}`} /> : null}
    </div>
  );
}
