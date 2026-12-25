// Row 2927: read the Host's saved presets for the selected Orvlet Engine model and remember the
// per-message "use model defaults" choice. The store stays the owner of the preset files.
import { useCallback, useEffect, useRef, useState } from "react";
import type { TaskPreset } from "@orvlet/shared/task-tuning";
import { useOptionalServices } from "@/hooks/useServices.js";
import { composerTaskKind, composerTaskPresetView, type ComposerTaskPresetView } from "./composerTaskPreset.js";

export function useComposerTaskPreset(input: {
  supportsTaskPresets: boolean;
  selectionScopeKey?: string;
  modelId?: string;
  mode?: string;
  text: string;
  attachmentBytes: number;
  attachmentNames?: readonly string[];
  reasoningLevel?: string;
  withheldTools?: readonly string[];
}): {
  note: ComposerTaskPresetView | null;
  useModelCardDefaultsRef: { readonly current: boolean };
  chooseDefaults: () => void;
  choosePreset: () => void;
  resetChoice: () => void;
} {
  const services = useOptionalServices();
  const [presets, setPresets] = useState<readonly TaskPreset[]>([]);
  const [usingDefaults, setUsingDefaults] = useState(false);
  const usingDefaultsRef = useRef(false);
  usingDefaultsRef.current = usingDefaults;
  const supportsTaskPresets = input.supportsTaskPresets;
  const selectionScopeKey = input.selectionScopeKey;
  const modelId = input.modelId;

  useEffect(() => {
    setUsingDefaults(false);
  }, [selectionScopeKey, modelId]);

  useEffect(() => {
    if (!supportsTaskPresets || !modelId || !services) {
      setPresets([]);
      return;
    }
    let cancelled = false;
    const load = () => {
      void services.providerSettingsService
        .orvletEngineTuning({ action: "taskPresets", model: modelId })
        .then((view) => {
          if (!cancelled) setPresets(view.taskPresets ?? []);
        })
        .catch(() => {
          if (!cancelled) setPresets([]);
        });
    };
    load();
    const onChanged = (event: Event) => {
      const changedModel = (event as CustomEvent<{ model?: string }>).detail?.model;
      if (!changedModel || changedModel === modelId) load();
    };
    if (typeof window !== "undefined") window.addEventListener("orvlet:task-presets-changed", onChanged);
    return () => {
      cancelled = true;
      if (typeof window !== "undefined") window.removeEventListener("orvlet:task-presets-changed", onChanged);
    };
  }, [modelId, services, supportsTaskPresets]);

  const kind = composerTaskKind(input);
  const preset = presets.find((item) => item.task === kind) ?? null;
  const chooseDefaults = useCallback(() => setUsingDefaults(true), []);
  const choosePreset = useCallback(() => setUsingDefaults(false), []);
  const resetChoice = useCallback(() => setUsingDefaults(false), []);
  return {
    note: preset ? composerTaskPresetView(preset, usingDefaults) : null,
    useModelCardDefaultsRef: usingDefaultsRef,
    chooseDefaults,
    choosePreset,
    resetChoice,
  };
}
