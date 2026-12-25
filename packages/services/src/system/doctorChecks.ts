/**
 * Host facts for `/doctor` in the desktop app (specs/context-and-doctor.md). The checks and fixes
 * are shared (`@orvlet/shared/session-diagnostics`); this module only reads this machine and the
 * Host's own services. It runs only when the user types /doctor. The provider check is the same
 * request as Settings → Models → Fetch models, with the saved key used for that request only.
 */
import { constants } from "node:fs";
import { access, stat, statfs } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { CommandSandboxSettingsView } from "@orvlet/shared/command-sandbox";
import { isSandboxedCommandMode } from "@orvlet/shared/command-sandbox";
import { describeCommandSandboxStatus } from "@orvlet/shared/command-sandbox-labels";
import {
  runDoctorChecks,
  type DoctorMcpServerFacts,
  type DoctorPorts,
  type DoctorProviderProbe,
  type DoctorReport,
} from "@orvlet/shared/session-diagnostics";
import { isLocalNetworkHost } from "../model-provider/providerModelDiscoveryHttp.js";
import { inspectLocalRuntime, type LocalRuntimeInspection } from "@orvlet/shared/local-runtime-inspection";
import { readDoctorHardwareFacts } from "@orvlet/shared/doctor-hardware";
import type { DoctorHardwareFacts } from "@orvlet/shared/session-diagnostics";

export interface DoctorCheckRequest {
  readonly workspacePath?: string;
  readonly workspaceIdentity?: string;
}

interface DoctorProviderView {
  readonly providerId: string;
  readonly providerName?: string | null;
  readonly enabled: boolean;
  readonly effectiveConfig: { readonly api?: { readonly baseUrl?: string | null } | null };
  readonly models: readonly { readonly modelId: string; readonly enabled: boolean }[];
}

type DiscoveryResponse =
  | { readonly ok: true; readonly models: readonly { readonly kind: string }[] }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } };

/** Host services the checks read. Each is optional so a Host without it reports "not available". */
export interface HostDoctorDependencies {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly dataDir?: string;
  readonly getProviderView?: () => Promise<{ readonly providers: readonly DoctorProviderView[] }>;
  readonly discoverModels?: (providerId: string) => Promise<DiscoveryResponse>;
  readonly readDefaultModelSelection?: () => Promise<{ providerId: string; modelId: string } | undefined>;
  readonly getCommandSandbox?: (request: DoctorCheckRequest) => Promise<CommandSandboxSettingsView>;
  readonly listMcpStatuses?: (
    request: Required<Pick<DoctorCheckRequest, "workspacePath">> & DoctorCheckRequest,
  ) => Promise<{ statuses: Readonly<Record<string, DoctorMcpServerFacts>> }>;
  readonly isExecutableFile?: (path: string) => Promise<boolean>;
  /** Local runtimes (GET only, no credential); defaults to `inspectLocalRuntime`. */
  readonly inspectRuntime?: (baseUrl: string) => Promise<LocalRuntimeInspection | undefined>;
  /** This Mac; defaults to `readDoctorHardwareFacts`. */
  readonly readHardware?: () => Promise<DoctorHardwareFacts>;
}

async function defaultIsExecutableFile(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** PATH plus the directories a GUI launch often misses (the same ones the agent's LSP lookup adds). */
export function executableSearchDirectories(env: NodeJS.ProcessEnv, home: string): string[] {
  const fromPath = (env.PATH ?? "").split(delimiter).filter(Boolean);
  const extra = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", join(home, ".cargo", "bin"), join(home, "go", "bin")];
  return [...new Set([...fromPath, ...extra])];
}

function toProbe(response: DiscoveryResponse): DoctorProviderProbe {
  if (response.ok) {
    return { ok: true, modelCount: response.models.filter((model) => model.kind === "chat").length };
  }
  const { code, message } = response.error;
  switch (code) {
    case "unauthorized":
      return { ok: false, reason: "unauthorized", message };
    case "unreachable":
    case "aborted":
      return { ok: false, reason: "unreachable", message };
    case "not-found":
      return { ok: false, reason: "not-found", message };
    case "invalid-base-url":
      return { ok: false, reason: "invalid", message };
    default:
      return { ok: false, reason: "other", message };
  }
}

function isLocalBaseUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try {
    return isLocalNetworkHost(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

export function createHostDoctorPorts(
  deps: HostDoctorDependencies,
  request: DoctorCheckRequest,
): DoctorPorts {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const home = deps.homeDir ?? homedir();
  const isExecutableFile = deps.isExecutableFile ?? defaultIsExecutableFile;
  const directories = executableSearchDirectories(env, home);
  const getProviderView = deps.getProviderView;
  const discoverModels = deps.discoverModels;
  const readDefault = deps.readDefaultModelSelection;
  const getCommandSandbox = deps.getCommandSandbox;
  const listMcpStatuses = deps.listMcpStatuses;
  const workspacePath = request.workspacePath?.trim();
  const dataDir = deps.dataDir;

  return {
    platform,
    ...(getProviderView && discoverModels
      ? {
          listProviders: async () =>
            (await getProviderView()).providers
              .filter((provider) => provider.enabled)
              .map((provider) => {
                const baseUrl = provider.effectiveConfig.api?.baseUrl ?? undefined;
                return {
                  id: provider.providerId,
                  name: provider.providerName?.trim() || provider.providerId,
                  ...(baseUrl ? { baseUrl } : {}),
                  local: isLocalBaseUrl(baseUrl),
                };
              }),
          probeProvider: async (provider) => toProbe(await discoverModels(provider.id)),
        }
      : {}),
    ...(readDefault && getProviderView
      ? {
          readDefaultModel: async () => {
            const selection = await readDefault();
            if (!selection) return null;
            const provider = (await getProviderView()).providers.find(
              (candidate) => candidate.providerId === selection.providerId,
            );
            const label = `${provider?.providerName?.trim() || selection.providerId} / ${selection.modelId}`;
            if (!provider) return { label, issue: "its provider is not set up" };
            if (!provider.enabled) return { label, issue: "its provider is turned off" };
            const model = provider.models.find((candidate) => candidate.modelId === selection.modelId);
            if (!model) return { label, issue: "the model is not available from its provider" };
            if (!model.enabled) return { label, issue: "the model is turned off" };
            return { label };
          },
        }
      : {}),
    ...(getCommandSandbox
      ? {
          readSandbox: async () => {
            const view = await getCommandSandbox(request);
            const policy = view.effective.policy;
            return {
              enforcement: view.enforcement,
              platform: view.platform,
              sandboxed: !view.error && isSandboxedCommandMode(policy.mode) && view.enforcement !== "none",
              policyLabel: describeCommandSandboxStatus({ policy, enforcement: view.enforcement }),
              ...(view.error ? { error: view.error } : {}),
            };
          },
        }
      : {}),
    findExecutable: async (name) => {
      for (const directory of directories) {
        const candidate = join(directory, name);
        if (await isExecutableFile(candidate)) return candidate;
      }
      return undefined;
    },
    ...(listMcpStatuses && workspacePath
      ? {
          listMcpServers: async () =>
            (
              await listMcpStatuses({
                workspacePath,
                ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
              })
            ).statuses,
        }
      : {}),
    ...(dataDir
      ? {
          readDisk: async () => {
            const info = await statfs(dataDir).catch(() => undefined);
            if (!info) return undefined;
            return {
              path: dataDir,
              freeBytes: Number(info.bavail) * Number(info.bsize),
              totalBytes: Number(info.blocks) * Number(info.bsize),
            };
          },
        }
      : {}),
    // Local runtimes and This Mac (specs/context-and-doctor.md): only local base URLs, GET only.
    inspectRuntime: async (provider) =>
      provider.local && provider.baseUrl ? (deps.inspectRuntime ?? ((baseUrl) => inspectLocalRuntime(baseUrl)))(provider.baseUrl) : undefined,
    readHardware: deps.readHardware ?? (() => readDoctorHardwareFacts(platform)),
  };
}

export function runHostDoctorChecks(
  deps: HostDoctorDependencies,
  request: DoctorCheckRequest = {},
): Promise<DoctorReport> {
  return runDoctorChecks(createHostDoctorPorts(deps, request));
}
