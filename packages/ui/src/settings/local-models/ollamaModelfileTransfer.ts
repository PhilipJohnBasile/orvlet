/** Import and export the Modelfile subset that an Orvlet preset can represent. */
import type { IPlatformService } from "@orvlet/shared";
import { readLocalFileText, type FileRangeReader } from "@/lib/readLocalFileText.js";
import type { EnginePresetForm } from "./engineRuntimeShared.js";
import { emptyPresetForm, formToPreset } from "./engineRuntimeShared.js";
import {
  OLLAMA_MODELFILE_MAX_BYTES,
  parseOllamaModelfile,
  renderOllamaModelfile,
} from "./ollamaModelfile.js";

export async function importOllamaModelfilePreset(
  form: EnginePresetForm,
  availableModelIds: readonly string[],
  files: FileRangeReader | null,
  platform: IPlatformService,
): Promise<{ form: EnginePresetForm } | { cancelled: true } | { error: string }> {
  if (!files) return { error: "Importing a Modelfile needs the local Host's file access." };
  try {
    const path = await platform.selectFile();
    if (!path) return { cancelled: true };
    const source = await readLocalFileText(files, path, OLLAMA_MODELFILE_MAX_BYTES);
    const parsed = parseOllamaModelfile(source, availableModelIds);
    if (!("value" in parsed)) return { error: parsed.error };
    const imported = parsed.value;
    return {
      form: {
        ...form,
        model: imported.model,
        temperature: imported.temperature === undefined ? "" : String(imported.temperature),
        topP: imported.topP === undefined ? "" : String(imported.topP),
        topK: imported.topK === undefined ? "" : String(imported.topK),
        minP: imported.minP === undefined ? "" : String(imported.minP),
        repetitionPenalty:
          imported.repetitionPenalty === undefined ? "" : String(imported.repetitionPenalty),
        maxTokens: imported.maxTokens === undefined ? "" : String(imported.maxTokens),
        seed: imported.seed === undefined ? "" : String(imported.seed),
        context: imported.contextTokens === undefined ? "auto" : String(imported.contextTokens),
        systemPrompt: imported.systemPrompt ?? "",
        stopSequences: imported.stopSequences?.length ? JSON.stringify(imported.stopSequences) : "",
      },
    };
  } catch (cause) {
    return { error: cause instanceof Error ? cause.message : String(cause) };
  }
}

export async function exportOllamaModelfilePreset(
  form: EnginePresetForm,
  platform: IPlatformService,
): Promise<{ saved: true } | { cancelled: true } | { error: string }> {
  if (!platform.saveFile) return { error: "Exporting a Modelfile needs the desktop save dialog." };
  const exportForm = {
    ...emptyPresetForm(form.model),
    temperature: form.temperature,
    topP: form.topP,
    topK: form.topK,
    minP: form.minP,
    repetitionPenalty: form.repetitionPenalty,
    maxTokens: form.maxTokens,
    seed: form.seed,
    context: form.context,
    systemPrompt: form.systemPrompt,
    stopSequences: form.stopSequences,
  };
  const parsed = formToPreset(exportForm);
  if (!("preset" in parsed)) return { error: parsed.error };
  const rendered = renderOllamaModelfile(parsed.preset);
  if (!("value" in rendered)) return { error: rendered.error };
  try {
    const bytes = new TextEncoder().encode(rendered.value.modelfile);
    const data = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
    const safeName = (
      form.alias ||
      parsed.preset.model.split(/[\\/]/u).at(-1) ||
      "model"
    ).replace(/[^A-Za-z0-9._-]/gu, "-");
    const result = await platform.saveFile({ data, suggestedName: `${safeName}.Modelfile` });
    if (result.canceled) return { cancelled: true };
    if (!result.success) return { error: result.error || "The Modelfile was not saved." };
    return { saved: true };
  } catch (cause) {
    return { error: cause instanceof Error ? cause.message : String(cause) };
  }
}
