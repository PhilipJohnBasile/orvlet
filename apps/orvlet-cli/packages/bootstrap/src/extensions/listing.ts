// Listing extensions for Settings and the "/" menu (specs/extensions.md, "Settings → Extensions").
// Listing loads an enabled extension in a scratch context only to read what it registers; none of
// its handlers run, and the result is cached by source hash.
import type { Logger } from "@orvlet/contracts";
import { extensionModelProviderId, type OrvletExtensionInfo } from "@orvlet/shared";
import type { ExtensionCandidate } from "./discovery.js";
import {
  hooksFor,
  MAX_ERRORS_PER_EXTENSION,
  readExtensionErrors,
  recordExtensionError,
  recordExtensionErrorOnce,
  track,
} from "./error-log.js";
import type { ExtensionCommandInfo } from "./host.js";
import { loadExtension } from "./loader.js";
import { selectExtensions, type SelectedExtension, type SelectionInput } from "./selection.js";

interface CachedSummary {
  hash: string;
  ok: boolean;
  message?: string;
  tools: OrvletExtensionInfo["tools"];
  commands: OrvletExtensionInfo["commands"];
  events: string[];
  contextProviders: string[];
  modelProviders: Array<{ id: string; title: string; models: ExtensionModelProviderSummaryModel[] }>;
  /** HTTP routes of a plugin extension (specs/plugin-surfaces.md, "HTTP routes"). */
  routes: NonNullable<OrvletExtensionInfo["routes"]>;
}

type ExtensionModelProviderSummaryModel = NonNullable<
  OrvletExtensionInfo["modelProviders"]
>[number]["models"][number];

const summaryCache = new Map<string, CachedSummary>();

async function summarize(selected: SelectedExtension, logger?: Logger, env?: NodeJS.ProcessEnv): Promise<CachedSummary> {
  const hash = selected.sources!.hash;
  const cached = summaryCache.get(selected.candidate.id);
  if (cached && cached.hash === hash) return cached;
  const result = await loadExtension(selected.candidate, selected.sources!, hooksFor(selected.candidate.id, logger), { env });
  let summary: CachedSummary;
  if (!result.ok) {
    recordExtensionError(selected.candidate.id, "load", result.message);
    summary = {
      hash,
      ok: false,
      message: result.message,
      tools: [],
      commands: [],
      events: [],
      contextProviders: [],
      modelProviders: [],
      routes: [],
    };
  } else {
    track(result.extension);
    const { registrations } = result.extension;
    summary = {
      hash,
      ok: true,
      tools: registrations.tools.map((tool) => ({
        name: tool.name,
        modelName: `ext__${selected.candidate.name}__${tool.name}`,
        rating: tool.rating,
        description: tool.description.slice(0, 300),
      })),
      commands: registrations.commands.map((command) => ({ name: command.name, description: command.description })),
      events: [...new Set(registrations.events.map((event) => event.event))],
      contextProviders: registrations.contextProviders.map((provider) => provider.name),
      modelProviders: registrations.modelProviders.map((provider) => ({
        id: provider.id,
        title: provider.title,
        models: provider.models.map((model) => ({ ...model })),
      })),
      routes: registrations.routes.map((route) => ({ method: route.method, path: route.path })),
    };
    // Listing only reads what the extension registers; nothing of it keeps running.
    result.extension.dispose();
  }
  summaryCache.set(selected.candidate.id, summary);
  return summary;
}

export interface ListWorkspaceExtensionsInput extends SelectionInput {
  logger?: Logger;
}

export interface WorkspaceExtensionsList {
  extensions: OrvletExtensionInfo[];
  userDirectory: string;
  projectDirectory?: string;
  folderTrusted: boolean;
  settingsError?: string;
}

export async function listWorkspaceExtensions(input: ListWorkspaceExtensionsInput): Promise<WorkspaceExtensionsList> {
  const selection = await selectExtensions(input);
  const extensions: OrvletExtensionInfo[] = [];
  for (const selected of selection.extensions) {
    const { candidate } = selected;
    let status = selected.status;
    let summary: CachedSummary | undefined;
    if (status === "loaded" && selected.sources) {
      summary = await summarize(selected, input.logger, input.env);
      if (!summary.ok) status = "failed";
    }
    if (selected.error) recordExtensionErrorOnce(candidate.id, selected.error);
    extensions.push({
      id: candidate.id,
      name: candidate.name,
      source: candidate.source,
      ...(candidate.pluginId ? { pluginId: candidate.pluginId } : {}),
      path: candidate.path,
      status,
      enabled: selected.enabled,
      allowToolInterception: selected.allowToolInterception,
      tools: summary?.tools ?? [],
      commands: summary?.commands ?? [],
      events: summary?.events ?? [],
      contextProviders: summary?.contextProviders ?? [],
      errors: readExtensionErrors(candidate.id).slice(-MAX_ERRORS_PER_EXTENSION),
      ...(selected.blockedReason ? { blockedReason: selected.blockedReason } : {}),
      // Model providers and their Allow state (specs/extensions-model-providers.md, "Consent").
      modelProviders: (status === "loaded" ? (summary?.modelProviders ?? []) : []).map((provider) => ({
        id: provider.id,
        providerId: extensionModelProviderId(candidate.id, provider.id),
        title: provider.title,
        models: provider.models.map((model) => ({ ...model })),
        allowed: selected.modelProviderGrants.allowed(provider.id),
        changed: selected.modelProviderGrants.changed(provider.id),
      })),
      ...(status === "loaded" && summary && summary.routes.length > 0 ? { routes: summary.routes.map((route) => ({ ...route })) } : {}),
    });
  }
  return {
    extensions,
    userDirectory: selection.paths.userDirectory,
    ...(selection.projectDirectory ? { projectDirectory: selection.projectDirectory } : {}),
    folderTrusted: selection.folderTrusted,
    ...(selection.settingsError ? { settingsError: selection.settingsError } : {}),
  };
}

/** Commands of the extensions that would load for this workspace (for the "/" menu). */
export async function listExtensionSlashCommands(input: ListWorkspaceExtensionsInput): Promise<ExtensionCommandInfo[]> {
  try {
    const selection = await selectExtensions(input);
    const commands: ExtensionCommandInfo[] = [];
    for (const selected of selection.extensions) {
      if (selected.status !== "loaded" || !selected.sources) continue;
      const summary = await summarize(selected, input.logger, input.env);
      for (const command of summary.commands) {
        commands.push({ ...command, extensionId: selected.candidate.id });
      }
    }
    return commands;
  } catch {
    return [];
  }
}

/**
 * The data a change needs: the current source hash (pinned when a project extension is enabled or
 * a model provider is allowed), whether it loads, and the model providers it registers.
 */
export async function findWorkspaceExtension(
  input: SelectionInput & { logger?: Logger },
  id: string,
): Promise<
  | {
      source: ExtensionCandidate["source"];
      hash?: string;
      folderTrusted: boolean;
      loaded: boolean;
      modelProviderIds: string[];
      /** The extension folder, or its file for a single-file extension. */
      path: string;
      status: string;
    }
  | undefined
> {
  const selection = await selectExtensions(input);
  const selected = selection.extensions.find((extension) => extension.candidate.id === id);
  if (!selected) return undefined;
  const loaded = selected.status === "loaded" && selected.sources !== undefined;
  const summary = loaded ? await summarize(selected, input.logger, input.env) : undefined;
  return {
    source: selected.candidate.source,
    ...(selected.sources ? { hash: selected.sources.hash } : {}),
    folderTrusted: selection.folderTrusted,
    loaded: loaded && summary?.ok === true,
    modelProviderIds: summary?.ok ? summary.modelProviders.map((provider) => provider.id) : [],
    path: selected.candidate.folder ?? selected.candidate.path,
    status: selected.status,
  };
}
