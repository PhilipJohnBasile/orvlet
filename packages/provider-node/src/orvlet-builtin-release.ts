import { z } from "zod";
import {
  parseOrvletBuiltinModelConfigRules,
  parseOrvletBuiltinProviderConfigRules,
  type ModelConfigRules,
  type ProviderConfigMap,
  type ProviderTemplateMap,
} from "@orvlet/provider";

export const ORVLET_BUILTIN_RELEASE_SCHEMA_VERSION = 1 as const;
// Frozen provider id of a retired hosted built-in provider that older release files may still contain.
const RETIRED_HOSTED_BUILTIN_PROVIDER_ID = "builtin:zapi";

export interface OrvletBuiltinConfigContent {
  readonly providers: ProviderConfigMap;
  readonly providerTemplates: ProviderTemplateMap;
  readonly modelConfigRules: ModelConfigRules;
}

export interface OrvletBuiltinRelease {
  readonly schemaVersion: typeof ORVLET_BUILTIN_RELEASE_SCHEMA_VERSION;
  readonly revision: number;
  readonly config: OrvletBuiltinConfigContent;
}

const releaseSchema = z
  .object({
    schemaVersion: z.literal(ORVLET_BUILTIN_RELEASE_SCHEMA_VERSION),
    revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    config: z
      .object({
        providerConfigRules: z.unknown(),
        modelConfigRules: z.unknown(),
      })
      .strict(),
  })
  .strict();

export function decodeOrvletBuiltinRelease(input: unknown): OrvletBuiltinRelease {
  const parsed = releaseSchema.parse(input);
  const { providers, providerTemplates } = parseOrvletBuiltinProviderConfigRules(
    parsed.config.providerConfigRules,
  );
  // A release that still declares the retired provider is rejected as a whole so the source falls back to a
  // compatible candidate (the bundled release) instead of reintroducing it.
  if (providers.has(RETIRED_HOSTED_BUILTIN_PROVIDER_ID)) {
    throw new Error(
      `The built-in release declares a retired provider: ${RETIRED_HOSTED_BUILTIN_PROVIDER_ID}`,
    );
  }
  return Object.freeze({
    schemaVersion: ORVLET_BUILTIN_RELEASE_SCHEMA_VERSION,
    revision: parsed.revision,
    config: Object.freeze({
      providers,
      providerTemplates,
      modelConfigRules: parseOrvletBuiltinModelConfigRules(parsed.config.modelConfigRules),
    }),
  });
}

export function encodeOrvletBuiltinRelease(release: OrvletBuiltinRelease): object {
  return {
    schemaVersion: ORVLET_BUILTIN_RELEASE_SCHEMA_VERSION,
    revision: release.revision,
    config: {
      providerConfigRules: {
        templateRules: release.config.providerTemplates.toJSON(),
        providerRules: release.config.providers.toJSON(),
      },
      modelConfigRules: release.config.modelConfigRules.toOrvletBuiltinJSON(),
    },
  };
}

export function serializeOrvletBuiltinRelease(release: OrvletBuiltinRelease): string {
  return JSON.stringify(encodeOrvletBuiltinRelease(release));
}
