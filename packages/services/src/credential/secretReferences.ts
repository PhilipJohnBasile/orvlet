import { createCommandSecretResolver, type CommandSecretResolver } from "@orvlet/shared/command-secret-resolver-node";
import { createOnePasswordResolver, type OnePasswordResolver } from "@orvlet/shared/onepassword-resolver-node";
import {
  isOnePasswordReference,
  looksLikeSecretReference,
  parseCommandSecretReference,
  type SecretProvider,
  type SecretReferenceVerificationResult,
} from "@orvlet/shared/secret-providers";
import { createSettingService } from "../setting/settingService.js";

/**
 * The Host's secret references (rows 3128, 3201, Wave 1E; specs/secret-providers.md). A credential-store
 * value, agent secret-request answer, or agent environment value that is an `op://` reference is resolved
 * through the user's own `op` CLI; a `cmd://<provider>/<key>` reference is resolved through the user's
 * configured local command provider. A failure is "unset". One resolver (and one cache) is shared by the
 * process, so Refresh in Settings reaches every caller.
 */

let onePasswordCurrent: { account: string | undefined; resolver: OnePasswordResolver } | undefined;
let commandCurrent: { signature: string; resolver: CommandSecretResolver } | undefined;

async function configuredProviders(): Promise<SecretProvider[]> {
  try {
    return (await createSettingService().get()).secretProviders ?? [];
  } catch {
    return [];
  }
}

function onePasswordProviderOf(providers: readonly SecretProvider[]): Extract<SecretProvider, { kind: "onepassword" }> | undefined {
  for (const provider of providers) if (provider.kind === "onepassword") return provider;
  return undefined;
}

function accountOf(providers: readonly SecretProvider[]): string | undefined {
  return onePasswordProviderOf(providers)?.account?.trim() || undefined;
}

async function onePasswordResolverFor(providers: readonly SecretProvider[]): Promise<OnePasswordResolver> {
  const account = accountOf(providers);
  if (!onePasswordCurrent || onePasswordCurrent.account !== account) {
    onePasswordCurrent = { account, resolver: createOnePasswordResolver({ provider: { account } }) };
  }
  return onePasswordCurrent.resolver;
}

function commandResolverFor(providers: readonly SecretProvider[]): CommandSecretResolver {
  const commands = new Map(
    providers.flatMap((provider) => (provider.kind === "command" ? [[provider.id, provider.command] as const] : [])),
  );
  const signature = [...commands].map(([id, command]) => `${id}\u0000${command}`).join("\u0001");
  if (!commandCurrent || commandCurrent.signature !== signature) {
    commandCurrent = {
      signature,
      resolver: createCommandSecretResolver({ lookup: (providerId) => (commands.has(providerId) ? { command: commands.get(providerId)! } : undefined) }),
    };
  }
  return commandCurrent.resolver;
}

/** The value itself, or the referenced secret; null when a reference cannot be resolved (unset). */
export async function resolveSecretReference(value: string): Promise<string | null> {
  if (!looksLikeSecretReference(value)) return value;
  const providers = await configuredProviders();
  if (isOnePasswordReference(value)) return (await (await onePasswordResolverFor(providers)).resolve(value)) ?? null;
  if (parseCommandSecretReference(value)) return (await commandResolverFor(providers).resolve(value)) ?? null;
  return null;
}

/** Forgets every resolved value; the next use asks the provider again (Settings → Secrets → Refresh). */
export async function refreshSecretReferences(): Promise<void> {
  const providers = await configuredProviders();
  (await onePasswordResolverFor(providers)).refresh();
  commandResolverFor(providers).refresh();
}

export interface VerifySecretReferenceOptions {
  /** Defaults to `true` (live pre-save check bypassing cache); pass `false` to honor the cache until Refresh. */
  fresh?: boolean;
}

/**
 * Live pre-save verification of a secret reference (Wave 1E; specs/secret-providers.md).
 * Checks syntax, provider configuration/availability, and resolution without ever returning
 * or logging the resolved secret plaintext.
 */
export async function verifySecretReference(
  reference: string,
  options?: VerifySecretReferenceOptions,
): Promise<SecretReferenceVerificationResult> {
  const trimmed = reference.trim();
  const fresh = options?.fresh !== false;
  if (!looksLikeSecretReference(trimmed)) {
    return {
      ok: false,
      code: "invalid_syntax",
      message: "That is not a reference. Use op://vault/item/field or cmd://provider/key.",
    };
  }

  const providers = await configuredProviders();

  if (trimmed.startsWith("op://")) {
    const provider = onePasswordProviderOf(providers);
    const providerMeta = provider ? { providerId: provider.id, providerLabel: provider.label } : {};
    if (!isOnePasswordReference(trimmed)) {
      return {
        ok: false,
        code: "invalid_syntax",
        kind: "onepassword",
        ...providerMeta,
        message: "That is not a valid 1Password reference. Use op://vault/item/field.",
      };
    }
    const resolver = await onePasswordResolverFor(providers);
    const outcome = await resolver.check(trimmed, { fresh });
    if (outcome.ok) {
      return {
        ok: true,
        kind: "onepassword",
        ...providerMeta,
        message: `Resolved. Verified through ${provider?.label ?? "1Password"}.`,
      };
    }
    if (outcome.code === "provider_unavailable") {
      return {
        ok: false,
        code: "provider_unavailable",
        kind: "onepassword",
        ...providerMeta,
        message: "The 1Password CLI (op) was not found or cannot be executed.",
      };
    }
    if (outcome.code === "empty_value") {
      return {
        ok: false,
        code: "empty_value",
        kind: "onepassword",
        ...providerMeta,
        message: "Could not be resolved. The 1Password item returned an empty value.",
      };
    }
    return {
      ok: false,
      code: "unresolved",
      kind: "onepassword",
      ...providerMeta,
      message: "Could not be resolved. Check that 1Password is signed in, unlocked, and the reference exists.",
    };
  }

  const parsed = parseCommandSecretReference(trimmed);
  if (!parsed) {
    return {
      ok: false,
      code: "invalid_syntax",
      kind: "command",
      message: "That is not a valid command reference. Use cmd://provider/key.",
    };
  }
  const commandProvider = providers.find(
    (provider): provider is Extract<SecretProvider, { kind: "command" }> =>
      provider.kind === "command" && provider.id === parsed.providerId,
  );
  if (!commandProvider) {
    return {
      ok: false,
      code: "provider_not_configured",
      kind: "command",
      providerId: parsed.providerId,
      message: `No command secret provider with id "${parsed.providerId}" is configured in Settings → Secrets.`,
    };
  }
  const outcome = await commandResolverFor(providers).check(trimmed, { fresh });
  if (outcome.ok) {
    return {
      ok: true,
      kind: "command",
      providerId: commandProvider.id,
      providerLabel: commandProvider.label,
      message: `Resolved. Verified through ${commandProvider.label}.`,
    };
  }
  if (outcome.code === "provider_unavailable") {
    return {
      ok: false,
      code: "provider_unavailable",
      kind: "command",
      providerId: commandProvider.id,
      providerLabel: commandProvider.label,
      message: `The command executable for "${commandProvider.label}" could not be found or executed.`,
    };
  }
  if (outcome.code === "empty_value") {
    return {
      ok: false,
      code: "empty_value",
      kind: "command",
      providerId: commandProvider.id,
      providerLabel: commandProvider.label,
      message: `Could not be resolved. "${commandProvider.label}" returned an empty value.`,
    };
  }
  return {
    ok: false,
    code: "unresolved",
    kind: "command",
    providerId: commandProvider.id,
    providerLabel: commandProvider.label,
    message: `Could not be resolved. Check "${commandProvider.label}" and that the key exists.`,
  };
}

/** Resolves one reference for the "Test a reference" check: whether it resolved, never the value. */
export async function testSecretReference(reference: string): Promise<boolean> {
  if (!looksLikeSecretReference(reference)) return false;
  const result = await verifySecretReference(reference, { fresh: false });
  return result.ok;
}
