/**
 * `/doctor` and `/context` facts for the CLI (specs/context-and-doctor.md). The checks and their
 * fixes live in `@orvlet/shared/session-diagnostics`; this file only gathers what this process can
 * see. Nothing is uploaded: the provider check asks each configured endpoint for its model list
 * without sending a credential, and every other check reads this machine only.
 */
import { statfs } from "node:fs/promises";
import { resolvePath, type ConfigResult } from "@orvlet/adapters/config";
import { ExecutableLocator } from "@orvlet/adapters/lsp";
import { CommandSandboxSettingsStore } from "@orvlet/adapters/sandbox";
import type { AgentRuntime } from "@orvlet/core";
import { isLocalNetworkHost } from "@orvlet/provider";
import { isSandboxedCommandMode } from "@orvlet/shared/command-sandbox";
import { describeCommandSandboxStatus } from "@orvlet/shared/command-sandbox-labels";
import type {
  ContextReportInput,
  DoctorMcpServerFacts,
  DoctorPorts,
  DoctorProvider,
  DoctorProviderProbe,
} from "@orvlet/shared/session-diagnostics";
import type { ProviderRegistryModelSource } from "./provider-registry-model-runtime.js";
import { inspectLocalRuntime } from "@orvlet/shared/local-runtime-inspection";
import { readDoctorHardwareFacts } from "@orvlet/shared/doctor-hardware";

const PROBE_TIMEOUT_MS = 5_000;

export interface CliDoctorDependencies {
  readonly configResult: ConfigResult;
  readonly providerRegistry: ProviderRegistryModelSource;
  readonly runtime: Pick<AgentRuntime, "getSessionModelSelection">;
  readonly workingDirectory: string;
  readonly listMcpServers: () => Promise<Readonly<Record<string, DoctorMcpServerFacts>>>;
  readonly fetchImpl?: typeof fetch;
  readonly platform?: NodeJS.Platform;
}

function isLocalBaseUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try {
    return isLocalNetworkHost(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

/**
 * Unauthenticated `GET {base}/models`: any HTTP answer proves the endpoint is reachable. The CLI
 * does not send the saved key here, so a 401 is reported as reachable with the key unchecked.
 */
export async function probeProviderEndpoint(
  provider: DoctorProvider,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<DoctorProviderProbe> {
  if (!provider.baseUrl) {
    return { ok: false, reason: "invalid", message: "The provider has no base URL." };
  }
  let url: URL;
  try {
    url = new URL(`${provider.baseUrl.replace(/\/+$/, "")}/models`);
  } catch {
    return { ok: false, reason: "invalid", message: `The base URL is not valid: ${provider.baseUrl}` };
  }
  let response: Response;
  try {
    response = await fetchImpl(url, { method: "GET", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
  } catch (error) {
    const message =
      error instanceof Error && error.name === "TimeoutError"
        ? `no answer within ${PROBE_TIMEOUT_MS / 1000} s`
        : error instanceof Error
          ? error.message
          : String(error);
    return { ok: false, reason: "unreachable", message };
  }
  await response.body?.cancel().catch(() => undefined);
  if (response.status === 401 || response.status === 403) {
    return { ok: true, note: "It asks for an API key; the CLI does not send your key for this check." };
  }
  if (response.status === 404) {
    return { ok: false, reason: "not-found", message: `${url.href} answered 404` };
  }
  if (!response.ok) {
    return { ok: false, reason: "other", message: `${url.href} answered HTTP ${response.status}` };
  }
  return { ok: true };
}

export function createCliDoctorPorts(deps: CliDoctorDependencies): DoctorPorts {
  const platform = deps.platform ?? process.platform;
  const locator = new ExecutableLocator();
  const sandboxStore = new CommandSandboxSettingsStore({ platform });
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  return {
    platform,
    listProviders: async () =>
      deps.providerRegistry.getView().providers.map((provider) => {
        const baseUrl = provider.config.api.baseUrl ?? undefined;
        return {
          id: provider.providerId,
          name: provider.providerName?.trim() || provider.providerId,
          ...(baseUrl ? { baseUrl } : {}),
          local: isLocalBaseUrl(baseUrl),
        };
      }),
    probeProvider: (provider) => probeProviderEndpoint(provider, fetchImpl),
    readDefaultModel: async () => {
      const selection = deps.runtime.getSessionModelSelection();
      if (!selection) return null;
      const label = `${selection.providerId}/${selection.modelId}`;
      const validation = deps.providerRegistry.validateSelection(selection);
      if (validation.ok) return { label };
      return {
        label,
        issue:
          validation.code === "provider-not-found"
            ? "its provider is not set up"
            : validation.code === "model-not-found"
              ? "the model is not available from its provider"
              : "its reasoning level is not supported by the model",
      };
    },
    readSandbox: async () => {
      const state = await sandboxStore.resolve({ workspaceRoot: deps.workingDirectory });
      return {
        enforcement: state.enforcement,
        platform,
        sandboxed: state.enforced,
        policyLabel: isSandboxedCommandMode(state.policy.mode)
          ? describeCommandSandboxStatus({ policy: state.policy, enforcement: state.enforcement })
          : "No sandbox",
        ...(state.settingsError ? { error: state.settingsError } : {}),
      };
    },
    findExecutable: (name) => locator.find(name),
    listMcpServers: deps.listMcpServers,
    readDisk: async () => {
      const path = resolvePath(deps.configResult.config.storage.dir);
      const info = await statfs(path).catch(() => undefined);
      if (!info) return undefined;
      return {
        path,
        freeBytes: Number(info.bavail) * Number(info.bsize),
        totalBytes: Number(info.blocks) * Number(info.bsize),
      };
    },
    // Local runtimes and This Mac (specs/context-and-doctor.md): only local base URLs, GET only.
    inspectRuntime: async (provider) =>
      provider.local && provider.baseUrl ? inspectLocalRuntime(provider.baseUrl, { fetchImpl }) : undefined,
    readHardware: () => readDoctorHardwareFacts(platform),
  };
}

/** The last main-session request's context facts, as `/context` reads them. */
export async function readCliContextReportInput(
  runtime: Pick<AgentRuntime, "getProjection">,
): Promise<ContextReportInput> {
  const projection = await runtime.getProjection();
  return {
    usedTokens: projection.contextUsed,
    windowTokens: projection.lastRequestContextWindow ?? projection.contextWindow,
    ...(projection.contextUsageBreakdown ? { breakdown: projection.contextUsageBreakdown } : {}),
  };
}
