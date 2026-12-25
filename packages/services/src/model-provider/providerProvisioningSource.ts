import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  providerProvisioningEnvelopeSchema,
  type ProviderProvisioningEnvelope,
} from "@orvlet/shared";
import {
  isLoopbackProviderBaseUrl,
  type PersonalProviderConfigRepository,
  type ProviderConfigLayerSnapshot,
} from "@orvlet/provider";
import { decodeProviderConfigFile, encodeProviderConfigFile } from "@orvlet/provider-node";

export interface ProviderProvisioningSource {
  read(syncId: string): Promise<ProviderProvisioningEnvelope>;
}

export interface ProviderProvisioningSourceOptions {
  readonly personalRepository: PersonalProviderConfigRepository;
  readonly personalConfigFilePath: string;
}

/** Read provisioning facts from the local environment; do not read or export the entire registry snapshot. */
export function createProviderProvisioningSource(
  options: ProviderProvisioningSourceOptions,
): ProviderProvisioningSource {
  return {
    async read(syncId: string): Promise<ProviderProvisioningEnvelope> {
      const personal = await readProvisionablePersonalConfig(
        options.personalRepository,
        options.personalConfigFilePath,
      );
      if (personal.providers.entries().some(([, provider]) => provider.access?.credentialRef)) {
        throw new Error("Providers with saved credentials must be configured securely on the remote host. Local credential references cannot be synchronized.");
      }
      // The default and the rule are read from the same lock, and the two reads cannot be combined into a nonexistent configuration version.
      const personalConfig = withoutMachineLocalProviders(encodeProviderConfigFile(personal).config);
      return providerProvisioningEnvelopeSchema.parse({
        schemaVersion: 1,
        syncId,
        personalConfig,
      });
    },
  };
}

/**
 * Providers served on this Mac's loopback address (a local model server) mean nothing on a remote
 * host, where the same address names the remote machine. They are left out of the copy together
 * with every rule, order entry and default that refers to them, so the remote keeps its own choice.
 */
export function withoutMachineLocalProviders<T extends Record<string, unknown>>(config: T): T {
  const providerRules = readProviderRules(config);
  const localIds = new Set(
    providerRules
      .filter((rule) => isLoopbackProviderBaseUrl(readBaseUrl(rule)))
      .map((rule) => rule.providerId as string),
  );
  if (localIds.size === 0) return config;
  const keep = (value: unknown) => !(isRecord(value) && localIds.has(value.providerId as string));
  const next: Record<string, unknown> = { ...config };
  next.providerConfigRules = { ...(config.providerConfigRules as object), providerRules: providerRules.filter(keep) };
  if (Array.isArray(config.providerOrder)) {
    next.providerOrder = config.providerOrder.filter((id: unknown) => !localIds.has(id as string));
  }
  if (isRecord(config.modelConfigRules)) {
    const rules = config.modelConfigRules;
    next.modelConfigRules = {
      ...rules,
      providerModelRules: Array.isArray(rules.providerModelRules) ? rules.providerModelRules.filter(keep) : rules.providerModelRules,
      manualProviderModelRules: Array.isArray(rules.manualProviderModelRules)
        ? rules.manualProviderModelRules.filter(keep)
        : rules.manualProviderModelRules,
    };
  }
  if (!keep(config.defaultModelSelection)) delete next.defaultModelSelection;
  if (isRecord(config.modelRoleDefaults)) {
    const roles = Object.fromEntries(Object.entries(config.modelRoleDefaults).filter(([, selection]) => keep(selection)));
    if (Object.keys(roles).length > 0) next.modelRoleDefaults = roles;
    else delete next.modelRoleDefaults;
  }
  return next as T;
}

function readProviderRules(config: Record<string, unknown>): Array<Record<string, unknown>> {
  const container = config.providerConfigRules;
  if (!isRecord(container) || !Array.isArray(container.providerRules)) return [];
  return container.providerRules.filter(isRecord);
}

function readBaseUrl(rule: Record<string, unknown>): string | undefined {
  const api = isRecord(rule.config) ? rule.config.api : undefined;
  return isRecord(api) && typeof api.baseUrl === "string" ? api.baseUrl : undefined;
}

/** Distributed reading cannot lower the memory of bad files as authority; Source and Target Use the same full reading limitation. */
export async function readProvisionablePersonalConfig(
  repository: PersonalProviderConfigRepository,
  filePath: string,
): Promise<ProviderConfigLayerSnapshot> {
  const personal = await repository.read();
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if (isFileNotFound(error)) {
      const rules = personal.models.toPersonalJSON();
      // First time no Personal The file is legally empty; the file disappears after the existing content cannot continue to export the old image.
      if (
        personal.providers.keys().length === 0 &&
        rules.providerModelRules.length === 0 &&
        rules.manualProviderModelRules.length === 0 &&
        !personal.providerOrder?.length &&
        personal.defaultModelSelection === undefined &&
        personal.modelRoleDefaults === undefined
      )
        return personal;
    }
    throw new Error(`local Personal Provider Config cannot synchronize: ${filePath}`, { cause: error });
  }
  try {
    const decoded = decodeProviderConfigFile(JSON.parse(raw) as unknown);
    const actualRevision = createHash("sha256")
      .update(JSON.stringify(encodeProviderConfigFile(decoded)))
      .digest("hex");
    if (actualRevision !== personal.revision) {
      throw new Error("Personal Provider Config Changes occur during reading");
    }
    return personal;
  } catch (error) {
    throw new Error(`local Personal Provider Config cannot synchronize: ${filePath}`, { cause: error });
  }
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

function isFileNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}
