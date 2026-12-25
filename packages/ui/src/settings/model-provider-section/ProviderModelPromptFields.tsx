import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { ModelConfigObject } from "@orvlet/provider";
import {
  ANTHROPIC_REQUEST_RULES_PREFERENCES,
  EDIT_FORMATS,
  PROMPT_PROFILE_PREFERENCES,
  TOOL_CALLING_MODES,
  TOOL_PROFILES,
} from "@orvlet/shared/model-config";
import { ModelConfigHelp } from "@/settings/model-provider-section/ModelConfigHelp.js";
import { ChoiceModelOptions } from "@/settings/model-provider-section/ProviderModelMetadataFields.js";
import type { ProviderModelDraftValues } from "@/settings/model-provider-section/ProviderModelMetadata.js";
import { OllamaKeepAliveField } from "@/settings/model-provider-section/OllamaKeepAliveField.js";
import { OllamaNumCtxField } from "@/settings/model-provider-section/OllamaNumCtxField.js";

/**
 * Prompt size (specs/provider-neutral-models.md "Prompt size"), Tool calling
 * (specs/local-model-agent-aids.md "Tool calling") and Edit format (specs/hashline-edits.md) in the
 * model editor.
 */

const EDIT_FORMAT_LABELS: Record<(typeof EDIT_FORMATS)[number], string> = {
  replace: "Replace text (Edit)",
  hashline: "Line anchors (HashlineEdit)",
};

/** Tool profile (specs/flint-model-library.md, "Coding-agent tool profile"). */
const TOOL_PROFILE_LABELS: Record<(typeof TOOL_PROFILES)[number], string> = {
  all: "All tools",
  "coding-agent": "Coding agent (shell, files, search)",
  "bash-only": "Bash only (shell is the only tool)",
};

/** Anthropic request rules (specs/anthropic-5x-compatibility.md). */
const ANTHROPIC_REQUEST_RULES_LABELS: Record<(typeof ANTHROPIC_REQUEST_RULES_PREFERENCES)[number], string> = {
  auto: "Auto",
  "5x": "Claude 5.x",
  earlier: "Earlier Claude models",
};

type PromptFieldDraftKeys =
  | "promptProfileValue"
  | "toolCallingValue"
  | "ollamaKeepAliveValue"
  | "ollamaNumCtxValue"
  | "editFormatValue"
  | "toolProfileValue"
  | "anthropicRequestRulesValue";
export function ProviderModelPromptFields({
  draft,
  personalConfig,
  providerId,
  allowOllamaNumCtx,
  validationAttempt = 0,
  onDraftChange,
}: {
  draft: Pick<ProviderModelDraftValues, PromptFieldDraftKeys>;
  personalConfig?: ModelConfigObject;
  /** The model's provider; an Ollama provider also shows Keep loaded. */
  providerId?: string;
  allowOllamaNumCtx?: boolean;
  validationAttempt?: number;
  onDraftChange: (
    patch: Partial<Pick<ProviderModelDraftValues, PromptFieldDraftKeys>>,
  ) => void;
}) {
  const { intl } = useOrvletIntl();
  const promptProfileLabel = intl.formatMessage({ id: "settings.modelProvider.promptProfile" });
  const toolCallingLabel = intl.formatMessage({ id: "settings.modelProvider.toolCalling" });
  return (
    <>
      <div data-model-prompt-profile="true">
        <div className="mb-1 block text-ui-base text-foreground-subtle">
          {promptProfileLabel}
          <ModelConfigHelp field="promptProfile" />
        </div>
        <ChoiceModelOptions
          label={promptProfileLabel}
          options={PROMPT_PROFILE_PREFERENCES.map((value) => ({
            value,
            label: intl.formatMessage({ id: `settings.modelProvider.promptProfile.${value}` }),
          }))}
          value={draft.promptProfileValue}
          overridden={personalConfig?.properties?.promptProfile != null}
          onChange={(promptProfileValue) => onDraftChange({ promptProfileValue })}
        />
      </div>
      <div data-model-tool-calling="true" className="mt-3">
        <div className="mb-1 block text-ui-base text-foreground-subtle">
          {toolCallingLabel}
          <ModelConfigHelp field="toolCalling" />
        </div>
        <ChoiceModelOptions
          label={toolCallingLabel}
          options={TOOL_CALLING_MODES.map((value) => ({
            value,
            label: intl.formatMessage({ id: `settings.modelProvider.toolCalling.${value}` }),
          }))}
          value={draft.toolCallingValue}
          overridden={personalConfig?.properties?.toolCalling != null}
          onChange={(toolCallingValue) => onDraftChange({ toolCallingValue })}
        />
      </div>
      <div data-model-edit-format="true" className="mt-3">
        <div className="mb-1 block text-ui-base text-foreground-subtle">
          Edit format
          <ModelConfigHelp field="editFormat" />
        </div>
        <ChoiceModelOptions
          label="Edit format"
          options={EDIT_FORMATS.map((value) => ({ value, label: EDIT_FORMAT_LABELS[value] }))}
          value={draft.editFormatValue ?? "replace"}
          overridden={personalConfig?.properties?.editFormat != null}
          onChange={(editFormatValue) => onDraftChange({ editFormatValue })}
        />
      </div>
      <div data-model-tool-profile="true" className="mt-3">
        <div className="mb-1 block text-ui-base text-foreground-subtle">
          Tool set
          <ModelConfigHelp field="toolProfile" />
        </div>
        <ChoiceModelOptions
          label="Tool set"
          options={TOOL_PROFILES.map((value) => ({ value, label: TOOL_PROFILE_LABELS[value] }))}
          value={draft.toolProfileValue ?? "all"}
          overridden={personalConfig?.properties?.toolProfile != null}
          onChange={(toolProfileValue) => onDraftChange({ toolProfileValue })}
        />
      </div>
      <div data-model-anthropic-request-rules="true" className="mt-3">
        <div className="mb-1 block text-ui-base text-foreground-subtle">
          Anthropic request rules
          <ModelConfigHelp field="anthropicRequestRules" />
        </div>
        <ChoiceModelOptions
          label="Anthropic request rules"
          options={ANTHROPIC_REQUEST_RULES_PREFERENCES.map((value) => ({
            value,
            label: ANTHROPIC_REQUEST_RULES_LABELS[value],
          }))}
          value={draft.anthropicRequestRulesValue ?? "auto"}
          overridden={personalConfig?.properties?.anthropicRequestRules != null}
          onChange={(anthropicRequestRulesValue) => onDraftChange({ anthropicRequestRulesValue })}
        />
      </div>
      <OllamaKeepAliveField
        providerId={providerId}
        value={draft.ollamaKeepAliveValue ?? "none"}
        {...(personalConfig ? { personalConfig } : {})}
        onChange={(ollamaKeepAliveValue) => onDraftChange({ ollamaKeepAliveValue })}
      />
      <OllamaNumCtxField
        providerId={providerId}
        value={draft.ollamaNumCtxValue ?? ""}
        {...(personalConfig ? { personalConfig } : {})}
        visible={allowOllamaNumCtx}
        validationAttempt={validationAttempt}
        onChange={(ollamaNumCtxValue) => onDraftChange({ ollamaNumCtxValue })}
      />
    </>
  );
}
