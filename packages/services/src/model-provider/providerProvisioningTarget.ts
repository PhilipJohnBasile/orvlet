import { readFile } from "node:fs/promises";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import {
  type PersonalProviderConfigRepository,
  type ProviderConfigLayerUpdate,
} from "@orvlet/provider";
import { decodeProviderConfigFile, encodeProviderConfigFile } from "@orvlet/provider-node";
import {
  providerProvisioningEnvelopeSchema,
  providerProvisioningResultSchema,
  type ProviderProvisioningEnvelope,
  type ProviderProvisioningResult,
} from "@orvlet/shared";
import type { ProviderRuntime } from "./providerRuntime.js";
import type { IProviderProvisioningTargetService } from "./providerProvisioning.js";
import { readProvisionablePersonalConfig } from "./providerProvisioningSource.js";

const PROVISIONING_SCHEMA_VERSION = 1 as const;

export interface ProviderProvisioningTargetOptions {
  readonly providerRuntime: ProviderRuntime;
  readonly personalRepository: PersonalProviderConfigRepository;
  readonly personalConfigFilePath: string;
  readonly stateFilePath: string;
}

interface ProvisioningStateRecord {
  readonly syncId: string;
  readonly result: ProviderProvisioningResult;
}

interface ProvisioningStateFile {
  readonly schemaVersion: typeof PROVISIONING_SCHEMA_VERSION;
  readonly records: readonly ProvisioningStateRecord[];
}

/** Provisioning target that operates on the target environment; responsible for writing to the store and rolling back when it fails. */
export function createProviderProvisioningTarget(
  options: ProviderProvisioningTargetOptions,
): IProviderProvisioningTargetService {
  return {
    async apply(input: ProviderProvisioningEnvelope): Promise<ProviderProvisioningResult> {
      const envelope = providerProvisioningEnvelopeSchema.parse(input);
      return withFileLock(options.stateFilePath, async () => {
        const previousState = await readStateFile(options.stateFilePath);
        const previousResult = previousState?.records.find(
          (record) => record.syncId === envelope.syncId,
        );
        if (previousResult) {
          return {
            ...previousResult.result,
            status: "already-applied",
          } satisfies ProviderProvisioningResult;
        }

        await options.providerRuntime.start();
        const personalUpdate = parsePersonalConfig(envelope);
        if (personalUpdate.providers.keys().length === 0) {
          // Nothing to copy (no providers, or only this Mac's machine-local ones): the remote keeps its
          // own provider file untouched. Replacing it with an empty copy would only remove the remote's
          // own providers, for example a runner's (specs/provider-credentials.md).
          const result = {
            syncId: envelope.syncId,
            status: "applied" as const,
            personalProviderCount: 0,
            rolledBack: false,
          } satisfies ProviderProvisioningResult;
          await writeStateFile(options.stateFilePath, appendStateRecord(previousState, result));
          return result;
        }
        const before = await captureBeforeState(options);
        // The copy adds and updates the providers it carries; providers that exist only on this
        // remote host (and their rules and defaults) are kept (specs/provider-credentials.md).
        const mergedUpdate = mergeWithRemoteOnlyProviders(before.personal, personalUpdate);
        const applied: AppliedProvisioningState = {
          personalConfig: false,
          personalConfigExpected: mergedUpdate,
        };

        try {
          // Register first, then write: low-level atomic writes must join the rollback collection even after the replacement completes.
          applied.personalConfig = true;
          await options.personalRepository.update((current) => {
            // Other fields may have been edited by someone during the write; the check and replace must happen under the same file lock.
            if (!samePersonalConfig(current, before.personal)) {
              throw new Error("Personal Provider Config Modified by other operations during sync");
            }
            return mergedUpdate;
          });

          let snapshot =
            await options.providerRuntime.registryService.refresh("provider-provisioning");
          // A default the remote cannot serve (for example a model that only this Mac's local server
          // provides) is dropped rather than failing the whole sync: the remote keeps its providers and
          // the user picks a model there. Only the defaults are removed, never a provider.
          const servable = withoutUnservableDefaults(mergedUpdate, (selection) =>
            isServableValidation(options.providerRuntime.registryService.validateSelection(selection)),
          );
          if (servable !== mergedUpdate) {
            const written = mergedUpdate;
            await options.personalRepository.update((current) => {
              if (!samePersonalConfig(current, written)) {
                throw new Error("Personal Provider Config Modified by other operations during sync");
              }
              return servable;
            });
            // Rollback now expects the reduced config, which is what is stored.
            applied.personalConfigExpected = servable;
            snapshot = await options.providerRuntime.registryService.refresh("provider-provisioning");
          }

          const result = {
            syncId: envelope.syncId,
            status: "applied" as const,
            personalProviderCount: personalUpdate.providers.keys().length,
            configRevision: snapshot.sourceRevisions.config,
            rolledBack: false,
          } satisfies ProviderProvisioningResult;
          await writeStateFile(options.stateFilePath, appendStateRecord(previousState, result));
          return result;
        } catch (error) {
          // On rollback, each domain performs its own CAS; if other errors come up, it is better to report them.
          // rollback_failed: you must not overwrite or delete the user's new configuration with a stale snapshot.
          const rollbackError = await rollback(before, applied, options);
          if (rollbackError) {
            return {
              syncId: envelope.syncId,
              status: "rollback_failed",
              personalProviderCount: before.personal.providers.keys().length,
              errorMessage: `${formatError(error)}; Rollback Failed: ${formatError(rollbackError)}`,
              rolledBack: false,
            } satisfies ProviderProvisioningResult;
          }
          return {
            syncId: envelope.syncId,
            status: "failed",
            personalProviderCount: before.personal.providers.keys().length,
            errorMessage: formatError(error),
            rolledBack: true,
          } satisfies ProviderProvisioningResult;
        }
      });
    },
  };
}

/**
 * The remote's personal configuration after a copy from the desktop: every provider in the copy is
 * added or replaced with its order entry and model rules; a provider only the remote has is kept
 * with its own order entry and model rules. The copy's default model and role defaults win; where
 * the copy has none, the remote's own is kept if its provider is still configured. Returns `incoming`
 * itself when the remote has no provider of its own.
 */
export function mergeWithRemoteOnlyProviders(
  remote: ProviderConfigLayerUpdate,
  incoming: ProviderConfigLayerUpdate,
): ProviderConfigLayerUpdate {
  const remoteConfig = encodeProviderConfigFile(remote).config as Record<string, unknown>;
  const incomingConfig = encodeProviderConfigFile(incoming).config as Record<string, unknown>;
  const incomingRules = readRuleList(incomingConfig.providerConfigRules, "providerRules");
  const incomingIds = new Set(incomingRules.map((rule) => rule.providerId));
  const remoteOnlyRules = readRuleList(remoteConfig.providerConfigRules, "providerRules").filter(
    (rule) => !incomingIds.has(rule.providerId),
  );
  if (remoteOnlyRules.length === 0) return incoming;
  const remoteOnly = new Set(remoteOnlyRules.map((rule) => rule.providerId));
  const configured = new Set([...incomingIds, ...remoteOnly]);
  const ofRemoteOnly = (rule: Record<string, unknown>) => remoteOnly.has(rule.providerId);
  const stillConfigured = (selection: unknown) => isRecord(selection) && configured.has(selection.providerId);

  const merged: Record<string, unknown> = {
    ...incomingConfig,
    providerConfigRules: { providerRules: [...incomingRules, ...remoteOnlyRules] },
    modelConfigRules: {
      providerModelRules: [
        ...readRuleList(incomingConfig.modelConfigRules, "providerModelRules"),
        ...readRuleList(remoteConfig.modelConfigRules, "providerModelRules").filter(ofRemoteOnly),
      ],
      manualProviderModelRules: [
        ...readRuleList(incomingConfig.modelConfigRules, "manualProviderModelRules"),
        ...readRuleList(remoteConfig.modelConfigRules, "manualProviderModelRules").filter(ofRemoteOnly),
      ],
    },
  };
  if (Array.isArray(incomingConfig.providerOrder) || Array.isArray(remoteConfig.providerOrder)) {
    const order = [...((incomingConfig.providerOrder as unknown[] | undefined) ?? [])];
    for (const id of (remoteConfig.providerOrder as unknown[] | undefined) ?? []) {
      if (remoteOnly.has(id as string) && !order.includes(id)) order.push(id);
    }
    merged.providerOrder = order;
  }
  if (incomingConfig.defaultModelSelection === undefined && stillConfigured(remoteConfig.defaultModelSelection)) {
    merged.defaultModelSelection = remoteConfig.defaultModelSelection;
  }
  const roles = {
    ...Object.fromEntries(
      Object.entries(isRecord(remoteConfig.modelRoleDefaults) ? remoteConfig.modelRoleDefaults : {}).filter(([, selection]) =>
        stillConfigured(selection),
      ),
    ),
    ...(isRecord(incomingConfig.modelRoleDefaults) ? incomingConfig.modelRoleDefaults : {}),
  };
  if (Object.keys(roles).length > 0) merged.modelRoleDefaults = roles;
  else delete merged.modelRoleDefaults;
  return decodeProviderConfigFile({ schemaVersion: 1, config: merged });
}

function readRuleList(container: unknown, key: string): Array<Record<string, unknown>> {
  if (!isRecord(container) || !Array.isArray(container[key])) return [];
  return (container[key] as unknown[]).filter(isRecord);
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

/**
 * A selection the remote can serve: its provider and model exist there. A missing or unsupported
 * reasoning level is not a reason to drop it; the effective selection normalizes the level when
 * the model is used (packages/provider/src/effective-model-selection.ts).
 */
export function isServableValidation(validation: { ok: boolean; code?: string }): boolean {
  return validation.ok || validation.code === "reasoning-level-missing" || validation.code === "reasoning-level-not-supported";
}

/** The update without a default or role default that the remote registry cannot serve; the same object when all are servable. */
export function withoutUnservableDefaults(
  update: ProviderConfigLayerUpdate,
  isServable: (selection: NonNullable<ProviderConfigLayerUpdate["defaultModelSelection"]>) => boolean,
): ProviderConfigLayerUpdate {
  const dropDefault = update.defaultModelSelection !== undefined && !isServable(update.defaultModelSelection);
  const roles = update.modelRoleDefaults;
  const keptRoles = roles
    ? Object.fromEntries(Object.entries(roles).filter(([, selection]) => selection === undefined || isServable(selection)))
    : undefined;
  const dropRoles = roles !== undefined && Object.keys(keptRoles ?? {}).length !== Object.keys(roles).length;
  if (!dropDefault && !dropRoles) return update;
  return {
    ...update,
    ...(dropDefault ? { defaultModelSelection: undefined } : {}),
    ...(dropRoles ? { modelRoleDefaults: keptRoles as ProviderConfigLayerUpdate["modelRoleDefaults"] } : {}),
  };
}

interface BeforeState {
  readonly personal: ProviderConfigLayerUpdate;
}

interface AppliedProvisioningState {
  personalConfig: boolean;
  personalConfigExpected: ProviderConfigLayerUpdate;
}

function parsePersonalConfig(envelope: ProviderProvisioningEnvelope): ProviderConfigLayerUpdate {
  // Official re-use and local storage Personal codec, No other field list or pattern judgment on the receiver end.
  return decodeProviderConfigFile({ schemaVersion: 1, config: envelope.personalConfig });
}

async function captureBeforeState(
  options: ProviderProvisioningTargetOptions,
): Promise<BeforeState> {
  const personal = await readProvisionablePersonalConfig(
    options.personalRepository,
    options.personalConfigFilePath,
  );
  return { personal };
}

async function rollback(
  before: BeforeState,
  applied: AppliedProvisioningState,
  options: ProviderProvisioningTargetOptions,
): Promise<Error | undefined> {
  const errors: unknown[] = [];
  if (applied.personalConfig) {
    try {
      await options.personalRepository.update((current) => {
        if (samePersonalConfig(current, before.personal)) return current;
        if (!samePersonalConfig(current, applied.personalConfigExpected)) {
          throw new Error("Personal Provider Config Modified by other operations during synchronization, jumping back to roll");
        }
        // Selection and Provider/Model Share one part CAS; It is not possible to roll back to make a mixed state or cover new options.
        return before.personal;
      });
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) {
    return new Error(errors.map(formatError).join("; "));
  }
  try {
    await options.providerRuntime.registryService.refresh("provider-provisioning-rollback");
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
  return undefined;
}

function samePersonalConfig(
  left: ProviderConfigLayerUpdate,
  right: ProviderConfigLayerUpdate,
): boolean {
  return (
    JSON.stringify(encodeProviderConfigFile(left)) ===
    JSON.stringify(encodeProviderConfigFile(right))
  );
}

async function readStateFile(filePath: string): Promise<ProvisioningStateFile | null> {
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8")) as Record<string, unknown>;
    if (parsed.schemaVersion !== PROVISIONING_SCHEMA_VERSION) {
      return null;
    }
    const rawRecords = Array.isArray(parsed.records)
      ? parsed.records
      : parsed.syncId && parsed.result
        ? [{ syncId: parsed.syncId, result: parsed.result }]
        : [];
    const records = rawRecords.flatMap((record) => {
      if (typeof record !== "object" || record === null) return [];
      const candidate = record as Record<string, unknown>;
      if (typeof candidate.syncId !== "string" || !candidate.syncId.trim()) return [];
      const result = providerProvisioningResultSchema.safeParse(candidate.result);
      return result.success ? [{ syncId: candidate.syncId, result: result.data }] : [];
    });
    return { schemaVersion: PROVISIONING_SCHEMA_VERSION, records };
  } catch (error) {
    if (isFileNotFound(error)) return null;
    return null;
  }
}

function appendStateRecord(
  previousState: ProvisioningStateFile | null,
  result: ProviderProvisioningResult,
): ProvisioningStateFile {
  const records = [
    ...(previousState?.records ?? []).filter((record) => record.syncId !== result.syncId),
    { syncId: result.syncId, result },
  ];
  return {
    schemaVersion: PROVISIONING_SCHEMA_VERSION,
    records,
  };
}

function writeStateFile(filePath: string, state: ProvisioningStateFile): Promise<void> {
  return atomicWritePrivateTextFile(filePath, `${JSON.stringify(state, null, 2)}\n`);
}

function isFileNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
