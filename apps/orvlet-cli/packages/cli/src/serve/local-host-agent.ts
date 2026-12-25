// Minimal headless Local Host composition for `orvlet service run` (specs/headless-server.md,
// specs/remote-control.md). Composes only the stdio agent service, settings, credentials, and
// provider runtime instead of the full desktop service graph (`createLocalServices`).
import { join } from "node:path";
import {
  createNodeProviderRuntimePathEnv,
  PERSONAL_PROVIDER_CONFIG_FILE_NAME,
} from "@orvlet/provider-node";
import type { CredentialEncryptionPort } from "@orvlet/services/credential/credentialEncryption";
import { createCredentialService } from "@orvlet/services/credential/credentialService";
import {
  createOrvletAgentService,
  createProviderConfigRuntime,
  createProviderRuntimeFromConfigRuntime,
  createProviderRequestAuthResolver,
  createWorkspaceModelProviderStore,
} from "@orvlet/services/node";
import type { IOrvletAgentService } from "@orvlet/services/orvlet-agent/orvletAgent";
import { getAppConfigDir } from "@orvlet/services/paths";
import { createSettingService } from "@orvlet/services/setting/settingService";
import {
  DEFAULT_ORVLET_MODEL_CONTEXT_BUDGET_STRATEGY,
  ORVLET_AGENT_CA_CERT_ENV_KEY,
  ORVLET_HTTP_PROXY_ENV_KEY,
  ORVLET_NO_PROXY_ENV_KEY,
  resolveAskUserQuestionAutoResolutionEnabled,
  memoryRuntimePreferencesFromSettings,
} from "@orvlet/shared";
import { CREDENTIAL_BROKER_CREDENTIAL_PREFIX } from "@orvlet/shared/credential-broker";
import { loadAdministratorRequirements } from "@orvlet/shared/managed-requirements-node";
import {
  extractPastedSecrets,
  pastedSecretCredentialKey,
} from "@orvlet/shared/pasted-secrets";

export interface LocalHostAgentHandle {
  readonly agent: IOrvletAgentService;
  dispose(): Promise<void>;
}

function buildHeadlessAgentNetworkEnv(input: {
  httpProxy?: string;
  noProxy?: string;
  caCertPath?: string;
}): Record<string, string> {
  const env: Record<string, string> = {};
  const proxy = input.httpProxy?.trim();
  if (proxy) {
    env.HTTP_PROXY = proxy;
    env.HTTPS_PROXY = proxy;
    env.ALL_PROXY = proxy;
    env[ORVLET_HTTP_PROXY_ENV_KEY] = proxy;
  }
  const noProxy = input.noProxy?.trim();
  if (noProxy) {
    env.NO_PROXY = noProxy;
    env.no_proxy = noProxy;
    env[ORVLET_NO_PROXY_ENV_KEY] = noProxy;
  }
  const caCert = input.caCertPath?.trim();
  if (caCert) {
    env.NODE_EXTRA_CA_CERTS = caCert;
    env[ORVLET_AGENT_CA_CERT_ENV_KEY] = caCert;
  }
  return env;
}

export function createHeadlessLocalHostAgent(options: {
  credentialEncryption: CredentialEncryptionPort;
  orvletBuiltinProviderConfigFilePath: string;
}): LocalHostAgentHandle {
  const settingService = createSettingService();
  const credentialService = createCredentialService({
    encryption: options.credentialEncryption,
    resolveSecretReferences: true,
  });
  const providerConfigRuntime = createProviderConfigRuntime({
    credentialStore: credentialService,
    orvletBuiltinFilePath: options.orvletBuiltinProviderConfigFilePath,
    personalFilePath: join(getAppConfigDir(), PERSONAL_PROVIDER_CONFIG_FILE_NAME),
  });
  const providerRuntime = createProviderRuntimeFromConfigRuntime({
    configRuntime: providerConfigRuntime,
  });

  const workspaceModelProviders = createWorkspaceModelProviderStore();
  const resolveProviderRequestAuth = createProviderRequestAuthResolver({
    start: () => providerRuntime.start(),
    registry: providerRuntime.registryService,
    credentialStore: credentialService,
    credentialSources: providerRuntime.credentialSources,
    readManagedRequirements: async () => (await loadAdministratorRequirements()).requirements,
    readWorkspaceProviders: async () => (await workspaceModelProviders.read()).file,
  });

  const agent = createOrvletAgentService({
    resolveProviderRequestAuth,
    resolveBrokerCredential: async (name: string) =>
      (await credentialService.load(`${CREDENTIAL_BROKER_CREDENTIAL_PREFIX}${name}`)) ?? undefined,
    protectPastedSecrets: async (text: string) => {
      const extracted = extractPastedSecrets(text);
      for (const secret of extracted.secrets) {
        await credentialService.save(pastedSecretCredentialKey(secret.id), secret.value);
      }
      return extracted.text;
    },
    resolveSpawnEnv: async () => {
      const [settings] = await Promise.all([settingService.get(), providerRuntime.start()]);
      await providerConfigRuntime.start();
      return {
        ORVLET_IMAGE_MAX_EDGE: settings.imageAttachmentMaxEdge === "original" ? "2000" : "1568",
        ...(settings.modelRequestRetriesDisabled === true
          ? { ORVLET_MODEL_RETRY_MAX_RETRIES: "0" }
          : {}),
        ...buildHeadlessAgentNetworkEnv({
          httpProxy: settings.httpProxy,
          noProxy: settings.httpProxyNoProxy,
          caCertPath: settings.httpProxyCaCertPath,
        }),
        ...createNodeProviderRuntimePathEnv({
          orvletBuiltinFilePath: await providerConfigRuntime.resolveOrvletBuiltinActiveFilePath(),
          personalFilePath: join(getAppConfigDir(), PERSONAL_PROVIDER_CONFIG_FILE_NAME),
        }),
      };
    },
    sessionRuntimePreferencesAuthority: "local",
    resolveSessionRuntimePreferences: async () => {
      const settings = await settingService.get();
      return {
        askUserQuestionAutoResolutionEnabled: resolveAskUserQuestionAutoResolutionEnabled(
          settings.askUserQuestionAutoResolutionEnabled,
        ),
        nativeSearchEnhancementsEnabled: settings.nativeSearchEnhancementsEnabled !== false,
        ...memoryRuntimePreferencesFromSettings(settings),
        autoCompactThresholdPercent: settings.autoCompactThresholdPercent,
        autoCompactStrategy: settings.autoCompactStrategy,
        ...(settings.systemPromptProfile && settings.systemPromptProfile !== "frontier-full"
          ? { systemPromptProfile: settings.systemPromptProfile }
          : {}),
        attachmentTokenBudget: settings.attachmentTokenBudget,
        contextHandoffMaxChars: settings.contextHandoffMaxChars,
        historyPersistence: settings.historyPersistence ?? "save-all",
        secureWipeOnDelete: settings.secureWipeOnDelete === true,
        modelContextBudgetStrategy: DEFAULT_ORVLET_MODEL_CONTEXT_BUDGET_STRATEGY,
        computerUse: {
          enabled: false,
          allowedApps: [],
          readOnlyApps: [],
          deniedApps: [],
        },
      };
    },
  });

  return {
    agent,
    dispose: async () => {
      try {
        await agent.disposeAllAndWait();
      } finally {
        providerRuntime.dispose();
        providerConfigRuntime.dispose();
      }
    },
  };
}
