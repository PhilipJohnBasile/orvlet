import { usePlatform } from "@/hooks/usePlatform.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import type { EnginePresetForm } from "./engineRuntimeShared.js";
import {
  exportOllamaModelfilePreset,
  importOllamaModelfilePreset,
} from "./ollamaModelfileTransfer.js";

export function OllamaModelfilePresetControls({
  form,
  modelIds,
  disabled,
  onFormChange,
  onError,
  onTransferringChange,
}: {
  form: EnginePresetForm;
  modelIds: readonly string[];
  disabled: boolean;
  onFormChange(patch: Partial<EnginePresetForm>): void;
  onError(message: string | null): void;
  onTransferringChange(transferring: boolean): void;
}) {
  const platform = usePlatform();
  const files = useOptionalBaseWorkspaceServices()?.fileService ?? null;

  const importModelfile = async () => {
    onError(null);
    onTransferringChange(true);
    try {
      const result = await importOllamaModelfilePreset(form, modelIds, files, platform);
      if ("error" in result) onError(result.error);
      if ("form" in result) onFormChange(result.form);
    } finally {
      onTransferringChange(false);
    }
  };

  const exportModelfile = async () => {
    onError(null);
    onTransferringChange(true);
    try {
      const result = await exportOllamaModelfilePreset(form, platform);
      if ("error" in result) onError(result.error);
    } finally {
      onTransferringChange(false);
    }
  };

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled}
          onClick={() => void importModelfile()}
        >
          Import Modelfile
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled}
          onClick={() => void exportModelfile()}
        >
          Export Modelfile
        </Button>
        <p className="text-ui-xs text-foreground-subtle">
          Import and export cover Ollama-compatible sampling, context, stop sequences and system
          prompt. Other Orvlet settings are not included.
        </p>
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <label className="space-y-1 text-ui-sm text-foreground-subtle">
          System prompt
          <Textarea
            aria-label="Preset system prompt"
            value={form.systemPrompt}
            onChange={(event) => onFormChange({ systemPrompt: event.target.value })}
            placeholder="Optional default system message"
          />
        </label>
        <label className="space-y-1 text-ui-sm text-foreground-subtle">
          Stop sequences (JSON array)
          <Textarea
            aria-label="Preset stop sequences"
            value={form.stopSequences}
            onChange={(event) => onFormChange({ stopSequences: event.target.value })}
            placeholder={'["USER:", "<|end|>"]'}
          />
        </label>
      </div>
    </>
  );
}
