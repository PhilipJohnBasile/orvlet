import { useEffect, useRef, useState } from "react";
import type { AppSettings, IPlatformService } from "@orvlet/shared";
import type { OrvletEnginePreset } from "@orvlet/shared/orvlet-engine-runtime";
import type { OrvletEngineStatus, OrvletEngineSupervisorState } from "@orvlet/shared/orvlet-engine";
import type { IServiceAccessor } from "@orvlet/services";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { describe } from "./localModelsShared.js";
import { isMtpDepthReceiptCurrent } from "./mtpDepthAutotune.js";

type Provider = IServiceAccessor["providerSettingsService"];
type Settings = IServiceAccessor["settingService"];
type Outcome = "applied" | "unchanged" | "conflict" | "managed" | "cancelled" | "withheld";
type Loaded = NonNullable<OrvletEngineStatus["model"]>;

/** A measured sweep result bound to the Engine generation and load it measured. */
export interface EngineTuningResult {
  readonly model: string;
  readonly alias?: string;
  readonly loadedAt?: number;
  readonly createdAt: string;
  readonly engineGeneration: number;
}

/**
 * What differs between Engine tuning sweeps (MTP depth, row 1115; GGUF layer map, row 1275): how a
 * sweep runs and is cancelled, when its winner is withheld, and the settings-owner command that saves
 * it. The hook below owns everything else: one sweep or save at a time, stale-model and replaced
 * service fences, and Restore previous.
 */
export interface EngineTuningAdapter<R extends EngineTuningResult> {
  /** Sentence-case name for logs and errors ("MTP depth", "Layer map"). */
  readonly label: string;
  /** The same name inside a sentence ("MTP depth", "layer map"). */
  readonly noun: string;
  canTune(loaded: Loaded): boolean;
  sweep(provider: Provider, id: string, loaded: Loaded): Promise<{ state: OrvletEngineSupervisorState; receipt: Omit<R, "engineGeneration"> }>;
  cancelSweep(provider: Provider, id: string): Promise<boolean>;
  withheld(result: R): readonly string[];
  /** The settings-owner command; undefined when this owner cannot save atomically. */
  save(settings: Settings, operationId: string, result: R, expected: OrvletEnginePreset | null): Promise<Outcome> | undefined;
  cancelSave(settings: Settings, operationId: string): Promise<boolean> | undefined;
  /** The saved preset holds this result's choice. */
  saved(preset: OrvletEnginePreset | null, result: R): boolean;
  /** Restore previous: puts `previous` back if the preset is still `expected`. */
  restore?(settings: Settings, operationId: string, result: R, expected: OrvletEnginePreset | null,
    previous: OrvletEnginePreset | null): Promise<Outcome> | undefined;
}

function capture(presets: readonly OrvletEnginePreset[], model: string, alias?: string): OrvletEnginePreset | null {
  const matches = presets.filter((preset) => preset.model === model && preset.alias === alias);
  if (matches.length > 1) throw new Error("The model has more than one matching Orvlet Engine preset.");
  return matches[0] ?? null;
}

/** UI projection only: the Host owns the sweep, ISettingService owns the persisted preset. */
export function useEngineTuning<R extends EngineTuningResult>(adapter: EngineTuningAdapter<R>, input: {
  state: OrvletEngineSupervisorState | undefined;
  onState(state: OrvletEngineSupervisorState): void;
  onError(message: string): void;
}) {
  const { providerSettingsService, settingService } = useServices();
  const { refresh } = useSettings();
  const platform = usePlatform();
  const [result, setResult] = useState<R | null>(null);
  const [open, setOpen] = useState(false);
  const [tuning, setTuning] = useState(false);
  const [applying, setApplying] = useState(false);
  /** The preset before the last Apply and the preset Apply wrote, for Restore previous. */
  const [applied, setApplied] = useState<{ result: R; before: OrvletEnginePreset | null; after: OrvletEnginePreset | null } | null>(null);
  const owner = useRef({ provider: providerSettingsService, settings: settingService, platform: platform as IPlatformService, epoch: 0, active: false });
  if (owner.current.provider !== providerSettingsService || owner.current.settings !== settingService || owner.current.platform !== platform) {
    owner.current = { provider: providerSettingsService, settings: settingService, platform,
      epoch: owner.current.epoch + 1, active: false };
  }
  type Owner = typeof owner.current;
  type Operation = { id: string; owner: Owner };
  const pending = useRef<Operation | null>(null);
  const applyingOperation = useRef<Operation | null>(null);
  const selected = useRef<{ result: R; preset: OrvletEnginePreset | null } | null>(null);
  const latest = useRef({ input, adapter });
  latest.current = { input, adapter };
  const isCurrent = (operation: Operation) => owner.current === operation.owner && operation.owner.active;
  const publishable = (operation: Operation, measured: R) =>
    isCurrent(operation) && selected.current?.result === measured &&
    latest.current.adapter.withheld(measured).length === 0 && isMtpDepthReceiptCurrent(measured, latest.current.input.state);
  const cancelSave = (operation: Operation, why: string) => {
    void latest.current.adapter.cancelSave(operation.owner.settings, operation.id)?.catch((error) =>
      logger.warn(`[${latest.current.adapter.label}] Cancelling ${why} failed`, error));
  };
  useEffect(() => {
    const captured = owner.current;
    captured.active = true;
    setResult(null); setOpen(false); setTuning(false); setApplying(false); setApplied(null);
    return () => {
      captured.active = false;
      if (pending.current?.owner === captured) {
        const operation = pending.current; pending.current = null;
        void latest.current.adapter.cancelSweep(captured.provider, operation.id).catch((error) =>
          logger.warn(`[${latest.current.adapter.label}] Cancelling the closed control failed`, error));
      }
      if (applyingOperation.current?.owner === captured) {
        const operation = applyingOperation.current; applyingOperation.current = null;
        cancelSave(operation, "the closed Apply");
      }
      selected.current = null;
    };
  }, [providerSettingsService, settingService, platform]);
  useEffect(() => {
    const operation = applyingOperation.current, measured = selected.current?.result;
    if (operation && measured && !isMtpDepthReceiptCurrent(measured, input.state)) cancelSave(operation, "a stale model Apply");
  }, [input.state?.generation, input.state?.process, input.state?.status?.model?.id,
    input.state?.status?.model?.alias, input.state?.status?.model?.loadedAt]);

  const tune = async () => {
    const state = latest.current.input.state;
    const loaded = state?.process === "running" ? state.status?.model : undefined;
    const { adapter: current } = latest.current;
    if (!state || !loaded || !current.canTune(loaded) ||
        pending.current || applyingOperation.current || !owner.current.active) return;
    const operation = { id: crypto.randomUUID(), owner: owner.current };
    pending.current = operation;
    setTuning(true); setResult(null); selected.current = null;
    try {
      const settings = await operation.owner.settings.get();
      if (!isCurrent(operation) || pending.current !== operation) return;
      const preset = structuredClone(capture(settings.orvletEnginePresets ?? [], loaded.id, loaded.alias ?? undefined));
      const view = await current.sweep(operation.owner.provider, operation.id, loaded);
      if (!isCurrent(operation) || pending.current !== operation) return;
      const next = { ...view.receipt, engineGeneration: view.state.generation } as R;
      if (view.state.generation !== state.generation || !isMtpDepthReceiptCurrent(next, view.state) ||
          !isMtpDepthReceiptCurrent(next, latest.current.input.state) || !isMtpDepthReceiptCurrent(next, state))
        throw new Error("The tuned target changed. Repeat the sweep on the current model.");
      selected.current = { result: next, preset };
      latest.current.input.onState(view.state);
      setResult(next); setOpen(true);
    } catch (error) {
      if (isCurrent(operation) && pending.current === operation)
        latest.current.input.onError(`${current.label} tuning: ${describe(error)}`);
    } finally {
      if (pending.current === operation) {
        pending.current = null;
        if (isCurrent(operation)) setTuning(false);
      }
    }
  };
  const cancel = async () => {
    const operation = pending.current;
    if (!operation || !isCurrent(operation)) return;
    try { await latest.current.adapter.cancelSweep(operation.owner.provider, operation.id); }
    catch (error) {
      if (isCurrent(operation) && pending.current === operation)
        latest.current.input.onError(`${latest.current.adapter.label} cancellation: ${describe(error)}`);
    }
  };
  /** One settings-owner write fenced by the measured model, the owner and the captured preset. */
  const write = async (operation: Operation, measured: R, expected: OrvletEnginePreset | null,
    command: () => Promise<Outcome> | undefined, current: () => boolean, verb: string, requireLoaded: boolean): Promise<{
      saved: AppSettings; target: OrvletEnginePreset | null; state: OrvletEngineSupervisorState } | null> => {
    const requireModel = (state: OrvletEngineSupervisorState) => {
      if (!isMtpDepthReceiptCurrent(measured, state))
        throw new Error(`The measured model is stale. Repeat the sweep before ${verb}.`);
    };
    // Restore previous is a settings-only revert; it stays possible after the model reloads.
    if (requireLoaded) {
      const state = await operation.owner.provider.getOrvletEngineState();
      if (!current()) return null;
      requireModel(state);
    }
    const settings = await operation.owner.settings.get();
    if (!current()) return null;
    if (JSON.stringify(capture(settings.orvletEnginePresets ?? [], measured.model, measured.alias)) !== JSON.stringify(expected))
      throw new Error("The target preset was edited during tuning. Repeat the sweep.");
    const checkedState = await operation.owner.provider.getOrvletEngineState();
    if (!current()) return null;
    if (requireLoaded) requireModel(checkedState);
    const pendingWrite = command();
    if (!pendingWrite) throw new Error("This settings owner does not support atomic Engine preset updates.");
    const outcome = await pendingWrite;
    if (!current()) return null;
    if (outcome === "conflict") throw new Error("The target preset changed before saving. Repeat the sweep.");
    if (outcome === "managed") throw new Error("The target preset is managed by policy and cannot be changed.");
    if (outcome === "withheld")
      throw new Error("The sweep ran under conditions that distort it, so its winner was not saved. Repeat the sweep under steady conditions.");
    if (outcome === "cancelled") throw new Error("The preset update was cancelled before saving.");
    const saved = await operation.owner.settings.get();
    if (!current()) return null;
    return { saved, state: checkedState, target: capture(saved.orvletEnginePresets ?? [], measured.model, measured.alias) };
  };
  const finish = async (operation: Operation, written: { saved: AppSettings; state: OrvletEngineSupervisorState },
    current: () => boolean) => {
    operation.owner.platform.syncAppSettings?.({ orvletEnginePresets: written.saved.orvletEnginePresets ?? [] });
    await refresh();
    if (!current()) return false;
    latest.current.input.onState(written.state);
    return true;
  };
  const apply = async () => {
    const selection = selected.current;
    if (!selection || applyingOperation.current || pending.current || !owner.current.active) return;
    const measured = selection.result;
    const operation = { id: crypto.randomUUID(), owner: owner.current };
    if (!publishable(operation, measured)) return;
    applyingOperation.current = operation;
    setApplying(true);
    const current = () => applyingOperation.current === operation && publishable(operation, measured);
    const { adapter: active } = latest.current;
    try {
      const written = await write(operation, measured, selection.preset,
        () => active.save(operation.owner.settings, operation.id, measured, selection.preset), current, "saving a winner", true);
      if (!written) return;
      if (!active.saved(written.target, measured))
        throw new Error(`The settings owner no longer has this ${active.noun} choice. Repeat the sweep.`);
      if (!(await finish(operation, written, current))) return;
      setApplied({ result: measured, before: selection.preset, after: written.target });
      setOpen(false);
    } catch (error) {
      if (current()) latest.current.input.onError(`Saving ${active.noun}: ${describe(error)}`);
    } finally {
      if (applyingOperation.current === operation) {
        applyingOperation.current = null;
        if (isCurrent(operation)) setApplying(false);
      }
    }
  };
  /** Restore previous: writes back the preset captured before Apply, if Apply's preset is unchanged. */
  const restore = async () => {
    const last = applied, { adapter: active } = latest.current;
    if (!last || !active.restore || applyingOperation.current || pending.current || !owner.current.active) return;
    const operation = { id: crypto.randomUUID(), owner: owner.current };
    applyingOperation.current = operation;
    setApplying(true);
    const current = () => applyingOperation.current === operation && isCurrent(operation);
    try {
      const written = await write(operation, last.result, last.after,
        () => active.restore!(operation.owner.settings, operation.id, last.result, last.after, last.before), current,
        "restoring the previous preset", false);
      if (!written) return;
      if (JSON.stringify(written.target) !== JSON.stringify(last.before))
        throw new Error("The settings owner did not restore the previous preset.");
      if (!(await finish(operation, written, current))) return;
      setApplied(null);
    } catch (error) {
      if (current()) latest.current.input.onError(`Restoring the previous ${active.noun}: ${describe(error)}`);
    } finally {
      if (applyingOperation.current === operation) {
        applyingOperation.current = null;
        if (isCurrent(operation)) setApplying(false);
      }
    }
  };
  return { result, open, setOpen, tuning, applying, tune, cancel, apply, restore,
    canRestore: applied !== null && adapter.restore !== undefined && !applying && !tuning,
    canApply: result !== null && selected.current?.result === result &&
      owner.current.active && adapter.withheld(result).length === 0 && isMtpDepthReceiptCurrent(result, input.state) };
}
