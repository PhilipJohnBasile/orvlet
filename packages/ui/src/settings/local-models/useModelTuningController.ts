// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Shared tuning controller hook used by both ModelTuningPanel (inline disclosure) and AutoTuneLabSection.
import { useCallback, useEffect, useRef, useState } from "react";
import type { OrvletEngineModelCard } from "@orvlet/shared/model-card-conformance";
import type { OrvletEnginePreset } from "@orvlet/shared/orvlet-engine-runtime";
import type {
  OrvletEngineSampledValue,
  OrvletEngineTuningBudget,
  OrvletEngineTuningGoal,
  OrvletEngineTuningHistoryEntry,
  OrvletEngineTuningProgress,
} from "@orvlet/shared/orvlet-engine-tuning";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { describe } from "./localModelsShared.js";
import { useTuningHistory } from "./useTuningHistory.js";

export const TUNING_GOALS: ReadonlyArray<{ value: OrvletEngineTuningGoal; label: string }> = [
  { value: "fastest", label: "Fastest" },
  { value: "balanced", label: "Balanced" },
  { value: "longestContext", label: "Longest context" },
  { value: "bestQuality", label: "Best quality" },
];

export const AB_CANDIDATES: ReadonlyArray<{
  value: "compiled-graphs" | "prompt-lookup" | "mtp" | "native-path" | "mlock" | "learned-residency";
  label: string;
}> = [
  { value: "prompt-lookup", label: "Prompt lookup depth 8" },
  { value: "mtp", label: "Multi-token prediction (MTP depth 2)" },
  { value: "compiled-graphs", label: "Compiled graphs" },
  { value: "native-path", label: "Native path (Flint kernel off)" },
  { value: "mlock", label: "Lock memory" },
  { value: "learned-residency", label: "Learned expert residency (streamed experts)" },
];

const POLL_MS = 1500;

export interface ModelTuningController {
  goal: OrvletEngineTuningGoal;
  setGoal: (goal: OrvletEngineTuningGoal) => void;
  budget: OrvletEngineTuningBudget;
  setBudget: (budget: OrvletEngineTuningBudget) => void;
  candidate: (typeof AB_CANDIDATES)[number]["value"];
  setCandidate: (candidate: (typeof AB_CANDIDATES)[number]["value"]) => void;
  progress: OrvletEngineTuningProgress | null;
  sampling: readonly OrvletEngineSampledValue[];
  card: OrvletEngineModelCard | undefined;
  override: { temperature: string; topP: string; topK: string };
  setOverride: React.Dispatch<React.SetStateAction<{ temperature: string; topP: string; topK: string }>>;
  running: boolean;
  history: readonly OrvletEngineTuningHistoryEntry[];
  refresh: () => Promise<void>;
  start: () => Promise<void>;
  cancel: () => void;
  runAB: () => Promise<void>;
  runCanary: () => Promise<void>;
  revert: () => Promise<void>;
  apply: (pick: OrvletEngineTuningGoal) => Promise<void>;
  applyCardDefaults: (values: { temperature?: number; topP?: number; topK?: number }) => Promise<void>;
  saveOverride: () => Promise<void>;
  resetOverride: () => Promise<void>;
}

export function useModelTuningController(options: {
  model: string | null;
  onBusy: (busy: boolean) => void;
  onError: (message: string) => void;
}): ModelTuningController {
  const { providerSettingsService } = useServices();
  const { settings, update } = useSettings();
  const { model, onBusy, onError } = options;

  const [goal, setGoal] = useState<OrvletEngineTuningGoal>("fastest");
  const [budget, setBudget] = useState<OrvletEngineTuningBudget>("quick");
  const [candidate, setCandidate] = useState<(typeof AB_CANDIDATES)[number]["value"]>("prompt-lookup");
  const [progress, setProgress] = useState<OrvletEngineTuningProgress | null>(null);
  const [sampling, setSampling] = useState<readonly OrvletEngineSampledValue[]>([]);
  const [card, setCard] = useState<OrvletEngineModelCard | undefined>();
  const [override, setOverride] = useState({ temperature: "", topP: "", topK: "" });
  const mounted = useRef(true);
  const callbacksRef = useRef({ onBusy, onError });
  callbacksRef.current = { onBusy, onError };
  const running = progress?.phase === "running";
  const history = useTuningHistory(model ?? "", progress?.phase);

  const fail = useCallback((error: unknown) => {
    logger.warn("Model tuning request failed", error);
    callbacksRef.current.onError(`Orvlet Engine: ${describe(error)}`);
  }, []);

  const refresh = useCallback(async () => {
    if (!model) {
      setProgress(null);
      setSampling([]);
      setCard(undefined);
      return;
    }
    try {
      const [statusView, view] = await Promise.all([
        providerSettingsService.orvletEngineTuning({ action: "status" }).catch(() => undefined),
        providerSettingsService.orvletEngineTuning({ action: "result", model }),
      ]);
      if (mounted.current) {
        if (statusView?.progress?.phase === "running") {
          setProgress(statusView.progress);
          callbacksRef.current.onBusy(true);
        } else if (view.progress) {
          setProgress((current) => (current?.phase === "running" ? current : (view.progress ?? null)));
        }
      }
      const defaults = await providerSettingsService.orvletEngineTuning({ action: "sampling", model });
      if (mounted.current) {
        setSampling(defaults.sampling ?? []);
        setCard(defaults.card);
      }
    } catch (error) {
      fail(error);
    }
  }, [providerSettingsService, model, fail]);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => {
      mounted.current = false;
    };
  }, [refresh]);

  useEffect(() => {
    if (!running || !model) return undefined;
    const timer = setInterval(() => {
      void providerSettingsService.orvletEngineTuning({ action: "status" }).then((view) => {
        if (!mounted.current || !view.progress) return;
        setProgress(view.progress);
        if (view.progress.phase !== "running") {
          callbacksRef.current.onBusy(false);
          void refresh();
        }
      }, fail);
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [running, model, providerSettingsService, refresh, fail]);

  const writeOverride = async (fields: { temperature?: number; topP?: number; topK?: number }) => {
    if (!model) return;
    const presets: OrvletEnginePreset[] = [...(settings?.orvletEnginePresets ?? [])];
    const index = presets.findIndex((preset) => preset.model === model && preset.alias === undefined);
    const { temperature: _t, topP: _p, topK: _k, ...rest } = index >= 0 ? presets[index]! : { model };
    const next = { ...rest, ...fields } as OrvletEnginePreset;
    const empty = Object.keys(next).every((key) => key === "model");
    if (index >= 0) presets.splice(index, 1, next);
    else presets.push(next);
    await update({ orvletEnginePresets: empty ? presets.filter((preset) => preset !== next) : presets });
    await new Promise((resolve) => setTimeout(resolve, 800));
    await refresh();
  };

  const applyCardDefaults = async (values: { temperature?: number; topP?: number; topK?: number }) => {
    if (!model) return;
    const existing = (settings?.orvletEnginePresets ?? []).find((preset) => preset.model === model && preset.alias === undefined);
    const kept: { temperature?: number; topP?: number; topK?: number } = {};
    if (existing?.temperature !== undefined) kept.temperature = existing.temperature;
    if (existing?.topP !== undefined) kept.topP = existing.topP;
    if (existing?.topK !== undefined) kept.topK = existing.topK;
    try {
      await writeOverride({ ...kept, ...values });
    } catch (error) {
      fail(error);
    }
  };

  const saveOverride = async () => {
    const fields: { temperature?: number; topP?: number; topK?: number } = {};
    if (override.temperature.trim()) fields.temperature = Number(override.temperature);
    if (override.topP.trim()) fields.topP = Number(override.topP);
    if (override.topK.trim()) fields.topK = Number(override.topK);
    if (Object.values(fields).some((value) => !Number.isFinite(value))) {
      onError("Overrides must be numbers.");
      return;
    }
    try {
      await writeOverride(fields);
    } catch (error) {
      fail(error);
    }
  };

  const resetOverride = async () => {
    setOverride({ temperature: "", topP: "", topK: "" });
    try {
      await writeOverride({});
    } catch (error) {
      fail(error);
    }
  };

  const start = async () => {
    if (!model) return;
    onBusy(true);
    try {
      const view = await providerSettingsService.orvletEngineTuning({ action: "start", model, goal, budget });
      if (view.progress) setProgress(view.progress);
    } catch (error) {
      onBusy(false);
      fail(error);
    }
  };

  const cancel = () => {
    void providerSettingsService.orvletEngineTuning({ action: "cancel" }).catch(fail);
  };

  const runAB = async () => {
    if (!model) return;
    onBusy(true);
    try {
      const view = await providerSettingsService.orvletEngineTuning({ action: "ab", model, candidate });
      if (view.progress) setProgress(view.progress);
    } catch (error) {
      onBusy(false);
      fail(error);
    }
  };

  const runCanary = async () => {
    if (!model) return;
    onBusy(true);
    try {
      const view = await providerSettingsService.orvletEngineTuning({ action: "canary", model });
      if (view.progress) setProgress(view.progress);
    } catch (error) {
      onBusy(false);
      fail(error);
    }
  };

  const revert = async () => {
    if (!model) return;
    try {
      await providerSettingsService.orvletEngineTuning({ action: "revert", model });
      setProgress(null);
      await refresh();
    } catch (error) {
      fail(error);
    }
  };

  const apply = async (pick: OrvletEngineTuningGoal) => {
    if (!model) return;
    try {
      const view = await providerSettingsService.orvletEngineTuning({ action: "apply", model, goal: pick });
      if (view.progress) setProgress(view.progress);
      else await refresh();
    } catch (error) {
      fail(error);
    }
  };

  return {
    goal,
    setGoal,
    budget,
    setBudget,
    candidate,
    setCandidate,
    progress,
    sampling,
    card,
    override,
    setOverride,
    running,
    history,
    refresh,
    start,
    cancel,
    runAB,
    runCanary,
    revert,
    apply,
    applyCardDefaults,
    saveOverride,
    resetOverride,
  };
}
