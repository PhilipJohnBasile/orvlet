import { z } from "zod";
import type { AppSettings } from "@orvlet/shared";
import {
  captureMtpTargetPreset, orvletEngineMtpPresetWinnerRequestSchema, orvletEngineTopologyPresetWinnerRequestSchema,
  saveMtpDepthWinner, saveTopologyWinner,
  type OrvletEngineTopologyPresetWinnerResult as PresetWriteResult,
} from "@orvlet/shared/orvlet-engine";
import { orvletEnginePresetsSchema, type OrvletEnginePreset } from "@orvlet/shared/orvlet-engine-runtime";

interface WinnerPersistence {
  enqueue(run: (shouldCommit: () => boolean, enterCommit: () => void) => Promise<void>): Promise<void>;
  lock<T>(run: () => Promise<T>): Promise<T>;
  read(): Promise<{ settings: AppSettings; preserved: Record<string, unknown> }>;
  managedPresets(): Promise<boolean>;
  write(settings: AppSettings, preserved: Record<string, unknown>,
    shouldCommit: () => boolean, enterCommit: () => void): Promise<void>;
}

interface PresetCommand {
  readonly operationId: string;
  readonly model: string;
  readonly alias?: string | undefined;
  readonly expectedPreset: OrvletEnginePreset | null;
}

/**
 * Part of the canonical settings owner: one target-only preset change through its queue, lock and
 * atomic stale-write predicate. `change` computes the next preset list from the current one.
 */
function createPresetWinnerOperations<Command extends PresetCommand, Refusal extends { outcome: string } = never>(persistence: WinnerPersistence, kind: string,
  parse: (request: unknown) => Command,
  change: (presets: OrvletEnginePreset[], command: Command) => { presets: unknown[]; changed: boolean },
  admit?: (command: Command) => Refusal | undefined) {
  const operations = new Map<string, { cancelled: boolean; committing: boolean }>();
  return {
    async apply(request: unknown): Promise<PresetWriteResult | Refusal> {
      const command = parse(request);
      const expected = command.expectedPreset;
      if (expected && (expected.model !== command.model || expected.alias !== command.alias))
        throw new Error(`The captured ${kind} preset does not identify this model and alias.`);
      const refused = admit?.(command);
      if (refused) return refused;
      if (operations.has(command.operationId)) throw new Error(`This ${kind} winner operation is already pending.`);
      if (operations.size >= 32) throw new Error(`Too many ${kind} winner operations are pending.`);
      const operation = { cancelled: false, committing: false };
      operations.set(command.operationId, operation);
      let result: PresetWriteResult = { outcome: "cancelled" };
      try {
        await persistence.enqueue((current, enterCommit) => persistence.lock(async () => {
          const shouldCommit = () => current() && !operation.cancelled;
          if (!shouldCommit()) return;
          if (await persistence.managedPresets()) { result = { outcome: "managed" }; return; }
          const { settings, preserved } = await persistence.read();
          if (!shouldCommit()) return;
          const presets = settings.orvletEnginePresets ?? [];
          if (JSON.stringify(captureMtpTargetPreset(presets, command.model, command.alias)) !==
              JSON.stringify(expected)) {
            result = { outcome: "conflict" }; return;
          }
          const next = change(presets, command);
          if (!next.changed) { result = { outcome: "unchanged" }; return; }
          const merged = { ...settings, orvletEnginePresets: orvletEnginePresetsSchema.parse(next.presets) };
          await persistence.write(merged, preserved, shouldCommit, () => {
            operation.committing = true;
            enterCommit();
          });
          if (shouldCommit()) result = { outcome: "applied" };
        }));
        return result;
      } catch (error) {
        if (operation.cancelled && !operation.committing) return { outcome: "cancelled" };
        throw error;
      } finally {
        if (operations.get(command.operationId) === operation) operations.delete(command.operationId);
      }
    },
    async cancel(operationId: string): Promise<boolean> {
      const id = z.string().uuid().parse(operationId);
      const operation = operations.get(id);
      if (!operation || operation.committing) return false;
      operation.cancelled = true;
      return true;
    },
  };
}

/** The tuned MTP depth of one preset (row 505). */
export function createMtpPresetWinnerOperations(persistence: WinnerPersistence) {
  return createPresetWinnerOperations(persistence, "MTP",
    (request) => orvletEngineMtpPresetWinnerRequestSchema.parse(request),
    (presets, command) => saveMtpDepthWinner(presets, command.model, command.alias, command.bestDepth, command.tuning),
    (command) => {
      // The settings owner enforces the measurement conditions itself (row 1115): a sweep without
      // recorded conditions, or one measured while throttled, hot or on changed power, is not saved.
      if (!command.receipt.conditions)
        throw new Error("The MTP receipt does not record its measurement conditions. Repeat the sweep.");
      return command.receipt.conditions.recommendationWithheld.length > 0 ? { outcome: "withheld" as const } : undefined;
    });
}

/** The measured GGUF layer map of one preset, or Restore previous (row 1275). */
export function createTopologyPresetWinnerOperations(persistence: WinnerPersistence) {
  return createPresetWinnerOperations(persistence, "layer map",
    (request) => orvletEngineTopologyPresetWinnerRequestSchema.parse(request),
    (presets, command) => saveTopologyWinner(presets, command.model, command.alias, command.change));
}
