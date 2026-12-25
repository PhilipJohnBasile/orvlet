/** One model found on this Mac in the Orvlet Engine card's list, with its fit estimate and Load button. */
import { Loader2Icon } from "lucide-react";
import type { OrvletEngineModel } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { ModelFitBadge } from "./ModelFitBadge.js";
import { formatBytes, formatTokens } from "./orvletEngineShared.js";
import { engineFormatFamily } from "../model-library/modelLibraryShared.js";
import { loadOptionsFitInput, type EngineLoadChoices } from "./engineRuntimeShared.js";

const SOURCE_LABELS: Record<string, string> = {
  huggingface: "Hugging Face cache",
  lmstudio: "LM Studio",
  ollama: "Ollama",
};

export function OrvletEngineModelRow({
  model,
  isLoaded,
  canReload = false,
  loading,
  usingInChat = false,
  disabled,
  memoryTotalBytes,
  choices,
  onLoad,
  onUseInChat,
}: {
  model: OrvletEngineModel;
  isLoaded: boolean;
  canReload?: boolean;
  loading: boolean;
  usingInChat?: boolean;
  disabled: boolean;
  memoryTotalBytes?: number;
  choices: EngineLoadChoices;
  onLoad: () => void;
  onUseInChat?: () => void;
}) {
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-2.5 last:border-b-0"
      data-testid="orvlet-engine-model"
    >
      <div className="min-w-0 flex-[1_1_12rem]">
        <p className="truncate text-ui-base text-foreground" title={model.path}>
          {model.id}
        </p>
        <p className="truncate text-ui-sm text-foreground-subtle">
          {[
            // Row 2668: name the runtime that serves the model (MLX or GGUF), then the stored format when it differs.
            (engineFormatFamily(model.format) ?? model.format).toUpperCase(),
            engineFormatFamily(model.format) !== undefined && engineFormatFamily(model.format) !== model.format ? model.format : undefined,
            model.quantization,
            formatBytes(model.sizeBytes),
            model.contextTokens ? `${formatTokens(model.contextTokens)} trained context` : undefined,
            `from ${SOURCE_LABELS[model.source] ?? "Orvlet"}`,
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      </div>
      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
        {/* The estimate before Load follows the Load options (specs/orvlet-engine.md, "Memory estimate"). */}
        <ModelFitBadge fit={loadOptionsFitInput(model, memoryTotalBytes, choices)} />
        {onUseInChat ? (
          <Button type="button" variant="secondary" size="sm" disabled={disabled} data-testid="orvlet-engine-use-in-chat" onClick={onUseInChat}>
            {usingInChat ? <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" /> : null}
            Use in chat
          </Button>
        ) : null}
        {isLoaded ? <span className="text-ui-sm text-foreground-subtle">Loaded</span> : null}
        {!isLoaded || canReload ? (
          <Button type="button" variant="outline" size="sm" disabled={disabled} data-testid="orvlet-engine-load" onClick={onLoad}>
            {loading ? <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" /> : null}
            {isLoaded ? "Reload" : "Load"}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
