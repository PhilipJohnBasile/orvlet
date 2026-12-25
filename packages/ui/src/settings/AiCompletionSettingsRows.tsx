// Settings → Appearance → File editor → AI completions (specs/inline-tab-completion.md, "Settings"):
// off by default; turning it on shows which provider and model receive code, and asks first when
// that endpoint is not on this Mac or the local network.
import { useCallback, useEffect, useState } from "react";
import {
  editorCompletionDescriptionSchema,
  editorCompletionModelOverrideSchema,
  type EditorCompletionModelOverride,
  type FimComparisonModelOption,
  type EditorCompletionDescription,
} from "@orvlet/shared";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import {
  COMPLETION_DELAY_MAX_MS,
  COMPLETION_DELAY_MIN_MS,
  useFileEditorSettings,
  type FimFormatSetting,
} from "@/lib/fileEditorSettings.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { WispCompletionRecommendation } from "./WispCompletionRecommendation.js";
import { confirmInlineCompletionConsent } from "../file-editor/inlineCompletionConsent.js";

const FIM_LABELS: Record<FimFormatSetting, string> = {
  auto: "Automatic",
  qwen: "Qwen",
  deepseek: "DeepSeek",
  starcoder: "StarCoder",
  off: "Off (always chat)",
};

function describePath(description: EditorCompletionDescription | null): string {
  if (!description) return "Checking the completion model…";
  if (!description.available) return description.reason ?? "No model is available.";
  const target = `${description.providerName ?? description.providerId} · ${description.modelId}`;
  const context = description.local && description.fimFormat === "qwen"
    ? " When privacy filtering is off, local Qwen and Wisp requests may include snippets from up to two recently opened files."
    : "";
  return description.path === "fim"
    ? `Sends the code around the cursor to ${target}, as a fill-in-the-middle request (${description.fimFormat}).${context}`
    : `Sends the code around the cursor to ${target} through chat, which is slower than a fill-in-the-middle model. Wisp and supported Qwen, DeepSeek and StarCoder coder models on a local server or the Orvlet Engine use the faster fill-in-the-middle path.`;
}

const FOLLOW_CHAT = "follow-chat";

function modelKey(model: EditorCompletionModelOverride) {
  return JSON.stringify([model.providerId, model.modelId]);
}

export function AiCompletionSettingsRows() {
  const settings = useFileEditorSettings((state) => state.settings);
  const update = useFileEditorSettings((state) => state.update);
  const service = useOptionalBaseWorkspaceServices()?.editorCompletionService ?? null;
  const confirm = useConfirmDialog();
  const [description, setDescription] = useState<EditorCompletionDescription | null>(null);
  const [modelOptions, setModelOptions] = useState<FimComparisonModelOption[]>([]);
  const { completionModel, fimFormat } = settings;
  const [delayText, setDelayText] = useState(String(settings.completionDelayMs));

  const readDescription = useCallback(async (): Promise<EditorCompletionDescription | null> => {
    if (!service) return null;
    try {
      const parsed = editorCompletionDescriptionSchema.safeParse(
        await service.describe({ workspacePath: "/", fimFormat, ...(completionModel ? { modelOverride: completionModel } : {}) }),
      );
      return parsed.success
        ? parsed.data
        : { available: false, local: false, reason: "Invalid answer from the Local Host." };
    } catch (error) {
      return {
        available: false,
        local: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }, [service, fimFormat, completionModel]);

  useEffect(() => {
    let disposed = false;
    setDescription(null);
    void readDescription().then((value) => {
      if (!disposed) setDescription(value);
    });
    return () => { disposed = true; };
  }, [readDescription]);

  useEffect(() => {
    if (!service) return;
    let disposed = false;
    void service.listFimComparisonModels()
      .then((options) => {
        if (!disposed) setModelOptions(options.filter(({ format, providerId, modelId }) =>
          format && editorCompletionModelOverrideSchema.safeParse({ providerId, modelId }).success));
      })
      .catch(() => {
        if (!disposed) setModelOptions([]);
      });
    return () => { disposed = true; };
  }, [service, completionModel]);

  const toggle = async (checked: boolean) => {
    if (!checked) {
      update({ aiCompletions: false });
      return;
    }
    const current = await readDescription();
    const stillSelected = () => {
      const latest = useFileEditorSettings.getState().settings;
      return latest.completionModel === completionModel && latest.fimFormat === fimFormat;
    };
    if (!stillSelected()) return;
    const alreadyConsented =
      current?.providerId &&
      (settings.completionConsentProviderIds.includes(current.providerId) ||
        settings.inlineCompletionConsentProviderIds.includes(current.providerId) ||
        settings.editFlowConsentProviderIds.includes(current.providerId));
    if (current?.available && !current.local && current.providerId && !alreadyConsented) {
      const allowed = await confirmInlineCompletionConsent({
        status: {
          kind: "needs-consent",
          text: "",
          providerId: current.providerId,
          ...(current.providerName ? { providerName: current.providerName } : {}),
          ...(current.modelId ? { modelId: current.modelId } : {}),
        },
        fileName: "the file editor",
        confirm,
      });
      if (!allowed || !stillSelected()) return;
      update({ aiCompletions: true });
      return;
    }
    update({ aiCompletions: true });
  };

  if (!service) return null;
  const selectedKey = completionModel ? modelKey(completionModel) : FOLLOW_CHAT;
  const savedModelMissing = completionModel && !modelOptions.some((option) => modelKey(option) === selectedKey);
  return (
    <>
      <SettingsRow
        label="AI completions"
        description={describePath(description)}
        control={
          <Switch
            id="file-editor-ai-completions"
            checked={settings.aiCompletions}
            aria-label="AI completions"
            data-testid="file-editor-setting-aiCompletions"
            onCheckedChange={(checked) => void toggle(checked)}
          />
        }
      />
      <SettingsRow
        label="Completion model"
        description="Choose a local fill-in-the-middle model for ghost text, or follow your chat model."
        control={
          <Select
            value={selectedKey}
            onValueChange={(value) => {
              if (value === FOLLOW_CHAT) {
                update({ completionModel: null });
                return;
              }
              const option = modelOptions.find((model) => modelKey(model) === value);
              if (option) update({ completionModel: { providerId: option.providerId, modelId: option.modelId } });
            }}
          >
            <SelectTrigger size="lg" className="w-full min-w-0 justify-between" aria-label="Completion model">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={FOLLOW_CHAT}>Follow current chat model</SelectItem>
              {savedModelMissing ? (
                <SelectItem value={selectedKey}>{completionModel.providerId} · {completionModel.modelId}</SelectItem>
              ) : null}
              {modelOptions.map((option) => (
                <SelectItem key={modelKey(option)} value={modelKey(option)}>
                  {option.providerName} · {option.modelId}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      <WispCompletionRecommendation />
      <SettingsRow
        label="Completion delay"
        description={`The pause after typing before a completion is requested, ${COMPLETION_DELAY_MIN_MS}–${COMPLETION_DELAY_MAX_MS} ms. The editor shows how long the last completion took.`}
        control={
          <Input
            type="number"
            inputMode="numeric"
            min={COMPLETION_DELAY_MIN_MS}
            max={COMPLETION_DELAY_MAX_MS}
            step={50}
            className="w-28"
            aria-label="Completion delay in milliseconds"
            value={delayText}
            onChange={(event) => setDelayText(event.target.value)}
            onBlur={() => {
              const value = Number(delayText);
              if (Number.isFinite(value)) update({ completionDelayMs: value });
              setDelayText(String(useFileEditorSettings.getState().settings.completionDelayMs));
            }}
          />
        }
      />
      <SettingsRow
        label="Multi-line completions"
        description="Suggest several lines, indented like the code around them. Off keeps one line."
        control={
          <Switch
            checked={settings.multilineCompletions}
            aria-label="Multi-line completions"
            onCheckedChange={(checked) => update({ multilineCompletions: checked })}
          />
        }
      />
      <SettingsRow
        label="Edit suggestions"
        description="Also suggests changes to the lines around the cursor, from your recent edits in this file: removed lines are struck through, Tab applies the edit. Uses your current chat model."
        control={
          <Switch
            checked={settings.editSuggestions}
            aria-label="Edit suggestions"
            data-testid="file-editor-setting-editSuggestions"
            disabled={!settings.aiCompletions}
            onCheckedChange={(checked) => update({ editSuggestions: checked })}
          />
        }
      />
      <SettingsRow
        label="Fill-in-the-middle format"
        description="Used for the Orvlet Engine or a keyless local model server. Automatic detects Wisp, Qwen Coder, DeepSeek Coder and StarCoder."
        control={
          <Select
            value={settings.fimFormat}
            onValueChange={(value) => update({ fimFormat: value as FimFormatSetting })}
          >
            <SelectTrigger
              size="lg"
              className="w-full min-w-0 justify-between"
              aria-label="Fill-in-the-middle format"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(FIM_LABELS) as FimFormatSetting[]).map((format) => (
                <SelectItem key={format} value={format}>
                  {FIM_LABELS[format]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
    </>
  );
}
