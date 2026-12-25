import { useId } from "react";
import { Input } from "@/components/ui/input.js";
import type { ModelConfigObject } from "@orvlet/provider";
import { useProviderSettingsServiceView } from "@/hooks/useProviderSettingsView.js";
import { useServices } from "@/hooks/useServices.js";
import { isOllamaProvider } from "@/settings/model-provider-section/OllamaKeepAliveField.js";
import { modelEditorControlStyle } from "@/settings/model-provider-section/modelEditorControlStyle.js";
import { parseOllamaNumCtxDraft } from "@/settings/model-provider-section/ollamaNumCtxDraft.js";

export function OllamaNumCtxField({
  providerId,
  value,
  personalConfig,
  visible = true,
  validationAttempt = 0,
  onChange,
}: {
  providerId?: string;
  value: string;
  personalConfig?: ModelConfigObject;
  /** Adding a new model uses the same dialog but can edit this after the model is saved. */
  visible?: boolean;
  validationAttempt?: number;
  onChange: (value: string) => void;
}) {
  const inputId = useId();
  const helpId = useId();
  const { providerSettingsService } = useServices();
  const read = useProviderSettingsServiceView(providerSettingsService);
  const provider =
    read.state.status === "ready" && providerId
      ? read.state.view.providers.find((entry) => entry.providerId === providerId)
      : undefined;
  if (
    !visible ||
    !provider ||
    !isOllamaProvider(provider.templateId, provider.effectiveConfig.api?.baseUrl)
  ) {
    return null;
  }

  const overridden = personalConfig?.properties?.ollamaNumCtx !== undefined;
  const invalid = validationAttempt > 0 && parseOllamaNumCtxDraft(value) === null;
  const errorId = invalid ? `${inputId}-error` : undefined;
  return (
    <div data-model-ollama-num-ctx="true" className="mt-3">
      <label htmlFor={inputId} className="mb-1 block text-ui-base text-foreground-subtle">
        Context length per request (Ollama)
      </label>
      <Input
        id={inputId}
        type="text"
        inputMode="numeric"
        pattern="[0-9]*"
        size="lg"
        value={value}
        aria-invalid={invalid}
        aria-describedby={errorId ? `${helpId} ${errorId}` : helpId}
        data-personal-override={overridden}
        className={modelEditorControlStyle(overridden)}
        onChange={(event) => onChange(event.target.value)}
      />
      <p id={helpId} className="mt-1 text-ui-caption text-foreground-subtle">
        Leave blank to use Ollama's default. When set, Orvlet sends this value as `options.num_ctx`
        in each native `/api/chat` request and budgets the prompt to fit. Required or named tool
        choice is not supported by this Ollama request path.
      </p>
      {invalid ? (
        <p id={errorId} className="mt-1 text-ui-caption text-destructive" role="alert">
          Enter a positive whole number within the safe integer range.
        </p>
      ) : null}
    </div>
  );
}
