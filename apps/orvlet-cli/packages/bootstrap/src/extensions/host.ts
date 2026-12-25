import { normalizeToolResult, readInterception } from "./result-parsers.js";
// The extension host of the agent process (specs/extensions.md). It decides which discovered
// extensions may load (settings, folder trust, approved source hash), loads them for a task,
// adapts them to the runtime's extension port, resolves their slash commands, lists them for
// Settings and keeps each extension's recent errors.
import type {
  ExtensionCompactionProviderDefinition,
  ExtensionContextProviderDefinition,
  ExtensionEventHandlerDefinition,
  ExtensionInterception,
  ExtensionToolDefinition,
  ExtensionToolResult,
  RuntimeExtensionPort,
} from "@orvlet/core";
import { formatCompactSummary, MAX_EXTENSION_COMPACTION_SUMMARY_CHARS } from "@orvlet/core";
import { type Logger } from "@orvlet/contracts";
import { isReservedOrvletSlashCommandName } from "../slash-command-surface.js";
import { cloneJson, hooksFor, logFor, recordExtensionError, track } from "./error-log.js";
import {
  describeError,
  EXTENSION_COMMAND_TIMEOUT_MS,
  EXTENSION_COMPACTION_TIMEOUT_MS,
  EXTENSION_CONTEXT_PROVIDER_TIMEOUT_MS,
  EXTENSION_EVENT_TIMEOUT_MS,
  loadExtension,
  type LoadedExtension,
} from "./loader.js";
import { allowedModelProviders, type ExtensionModelProvider } from "./model-providers.js";
import { createLiveExtensionSession } from "./live-session.js";
import { startPluginRoutes } from "./plugin-routes.js";
import type { ExtensionCandidate } from "./discovery.js";
import { selectExtensions, type ModelProviderGrants, type Selection, type SelectionInput } from "./selection.js";
import {
  createExtensionInstructionSinkHolder,
  createSessionInstructionApi,
  type ExtensionInstructionSinkHolder,
} from "./session-instructions.js";

const MODEL_TOOL_NAME_MAX_CHARS = 64;

export interface ExtensionCommandInfo {
  name: string;
  description: string;
  argumentHint?: string;
  extensionId: string;
}

/** A widget's rendering (specs/extensions.md, "Widgets"); `error` replaces `markdown` on failure. */
export interface ExtensionWidgetView {
  extensionId: string;
  name: string;
  title: string;
  markdown?: string;
  error?: string;
}
export const EXTENSION_WIDGET_TIMEOUT_MS = 5_000;
export const EXTENSION_WIDGET_MAX_MARKDOWN_CHARS = 4_000;

export interface ExtensionSession {
  port: RuntimeExtensionPort;
  /** Renders every widget once, in load order. Never throws. */
  renderWidgets(): Promise<ExtensionWidgetView[]>;
  commands(): readonly ExtensionCommandInfo[];
  /** The prompt for `/name args` when `name` is an extension command; undefined otherwise. */
  resolveCommand(text: string, options?: { signal?: AbortSignal }): Promise<string | undefined>;
  /**
   * Model providers this task offers: registered by its loaded extensions and allowed for their
   * current source when the extensions loaded (specs/extensions-model-providers.md).
   */
  modelProviders(): readonly ExtensionModelProvider[];
  dispose(): void;
}

export interface LoadSessionExtensionsInput extends SelectionInput {
  sessionId: string;
  logger?: Logger;
  /** Command names already taken by built-in, custom or plugin commands. */
  isCommandTaken?: (name: string) => boolean;
  /** The task's model stream idle timeout; bounds every step of an extension model's reply. */
  modelStreamIdleTimeoutMs?: number;
}

const EMPTY_PORT: RuntimeExtensionPort = {
  tools: () => [],
  eventHandlers: () => [],
  contextProviders: () => [],
  compactionProviders: () => [],
};

export const EMPTY_EXTENSION_SESSION: ExtensionSession = {
  port: EMPTY_PORT,
  renderWidgets: async () => [],
  commands: () => [],
  resolveCommand: async () => undefined,
  modelProviders: () => [],
  dispose: () => undefined,
};

export interface LoadedSessionExtension {
  extension: LoadedExtension;
  allowToolInterception: boolean;
  modelProviderGrants: ModelProviderGrants;
}

export async function loadSessionExtensions(input: LoadSessionExtensionsInput): Promise<ExtensionSession> {
  let selection: Selection;
  try {
    selection = await selectExtensions(input);
  } catch (error) {
    input.logger?.warn("Extensions could not be discovered", {
      event: "extensions.discovery.failed",
      module: "bootstrap.extensions",
      error: describeError(error),
    });
    return EMPTY_EXTENSION_SESSION;
  }
  // One holder per task; the runtime binds its keyed instruction store when it starts, and every
  // plugin extension of the task reaches it through `orvlet.sessionInstructions`.
  const instructionSink = createExtensionInstructionSinkHolder();
  const instructionsFor = (candidate: ExtensionCandidate) => createSessionInstructionApi(candidate, instructionSink);
  const loaded: LoadedSessionExtension[] = [];
  for (const selected of selection.extensions) {
    if (selected.error) recordExtensionError(selected.candidate.id, "discovery", selected.error);
    if (selected.status !== "loaded" || !selected.sources) continue;
    const result = await loadExtension(selected.candidate, selected.sources, hooksFor(selected.candidate.id, input.logger), {
      env: input.env,
      sessionInstructions: instructionsFor(selected.candidate),
    });
    if (!result.ok) {
      recordExtensionError(selected.candidate.id, "load", result.message);
      input.logger?.warn("Extension failed to load", {
        event: "extensions.load.failed",
        module: "bootstrap.extensions",
        extensionId: selected.candidate.id,
      });
      continue;
    }
    track(result.extension);
    const { allowToolInterception, modelProviderGrants } = selected;
    loaded.push({ extension: result.extension, allowToolInterception, modelProviderGrants });
  }
  const session = createLiveExtensionSession(
    loaded,
    input,
    (loadedExtensions, liveInput) => createExtensionSession(loadedExtensions, liveInput, instructionSink),
    { sessionInstructionsFor: instructionsFor },
  );
  // HTTP routes of plugin extensions (specs/plugin-surfaces.md, "HTTP routes").
  if (!loaded.some(({ extension }) => extension.registrations.routes.length > 0)) return session;
  const routes = await startPluginRoutes({
    loaded: loaded.map(({ extension }) => extension),
    env: input.env ?? process.env,
    sessionId: input.sessionId,
  });
  return {
    ...session,
    dispose() {
      void routes.dispose();
      session.dispose();
    },
  };
}

function createExtensionSession(
  loaded: readonly LoadedSessionExtension[],
  input: LoadSessionExtensionsInput,
  instructionSink: ExtensionInstructionSinkHolder,
): ExtensionSession {
  const tools: ExtensionToolDefinition[] = [];
  const eventHandlers: ExtensionEventHandlerDefinition[] = [];
  const contextProviders: ExtensionContextProviderDefinition[] = [];
  const compactionProviders: ExtensionCompactionProviderDefinition[] = [];
  const commands = new Map<string, { info: ExtensionCommandInfo; extension: LoadedExtension; handler: (...args: unknown[]) => unknown }>();
  const toolNames = new Set<string>();
  const modelProviders: ExtensionModelProvider[] = [];

  for (const { extension, allowToolInterception, modelProviderGrants } of loaded) {
    const { candidate } = extension;
    // Model providers (specs/extensions-model-providers.md): only those allowed for this source.
    modelProviders.push(...allowedModelProviders(extension, modelProviderGrants, input));
    for (const tool of extension.registrations.tools) {
      const modelName = `ext__${candidate.name}__${tool.name}`;
      if (modelName.length > MODEL_TOOL_NAME_MAX_CHARS) {
        recordExtensionError(candidate.id, "load", `Tool ${tool.name}: ${modelName} is longer than ${MODEL_TOOL_NAME_MAX_CHARS} characters.`);
        continue;
      }
      if (toolNames.has(modelName)) {
        recordExtensionError(candidate.id, "load", `Tool ${modelName} is already registered by another extension.`);
        continue;
      }
      toolNames.add(modelName);
      tools.push({
        extensionId: candidate.id,
        extensionName: candidate.name,
        name: tool.name,
        modelName,
        description: tool.description,
        inputSchema: tool.inputSchema,
        rating: tool.rating,
        timeoutMs: tool.timeoutMs,
        invoke: async (toolInput, context): Promise<ExtensionToolResult> => {
          const result = await extension.invoke(
            "tool",
            tool.handler,
            [cloneJson(toolInput), { ...context, log: logFor(candidate.id, input.logger) }],
            tool.timeoutMs,
            context.signal,
          );
          if (!result.ok) {
            return { isError: true, content: result.cancelled ? "Cancelled." : `Extension tool failed: ${result.message}` };
          }
          return normalizeToolResult(result.value);
        },
      });
    }
    for (const registration of extension.registrations.events) {
      const intercept = allowToolInterception && registration.event === "tool_call";
      eventHandlers.push({
        extensionId: candidate.id,
        event: registration.event,
        intercept,
        invoke: async (payload, signal): Promise<ExtensionInterception | undefined> => {
          const result = await extension.invoke("event", registration.handler, [payload], EXTENSION_EVENT_TIMEOUT_MS, signal);
          if (!intercept || !result.ok) return undefined;
          return readInterception(result.value);
        },
      });
    }
    for (const provider of extension.registrations.contextProviders) {
      contextProviders.push({
        extensionId: candidate.id,
        name: provider.name,
        invoke: async (context) => {
          const result = await extension.invoke<unknown>("context", provider.handler, [{ ...context }], EXTENSION_CONTEXT_PROVIDER_TIMEOUT_MS);
          if (!result.ok) return "";
          if (typeof result.value !== "string") {
            if (result.value !== undefined && result.value !== null) {
              recordExtensionError(candidate.id, "context", `Context provider ${provider.name} must return a string.`);
            }
            return "";
          }
          return result.value;
        },
      });
    }
    for (const provider of extension.registrations.compactionProviders) {
      if (compactionProviders.length > 0) {
        recordExtensionError(
          candidate.id,
          "compaction",
          `Compaction provider ${provider.name} was not added because another extension already registered one for this task.`,
        );
        continue;
      }
      compactionProviders.push({
        extensionId: candidate.id,
        name: provider.name,
        invoke: async (context) => {
          if (context.signal.aborted) return { ok: false, cancelled: true };
          const entries = cloneJson(context.entries);
          if (!Array.isArray(entries)) {
            recordExtensionError(candidate.id, "compaction", `Compaction provider ${provider.name} received entries that could not be copied as JSON.`);
            return { ok: false };
          }
          deepFreezeJson(entries);
          const controller = new AbortController();
          const abortFromCaller = () => controller.abort();
          context.signal.addEventListener("abort", abortFromCaller, { once: true });
          let timedOut = false;
          const timeout = setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, EXTENSION_COMPACTION_TIMEOUT_MS);
          if (context.signal.aborted) controller.abort();
          try {
            const result = await extension.invoke<unknown>(
              "compaction",
              provider.handler,
              [{
                entries,
                workspacePath: context.workspacePath,
                sessionId: context.sessionId,
                trigger: context.trigger,
                signal: controller.signal,
              }],
              EXTENSION_COMPACTION_TIMEOUT_MS,
              controller.signal,
            );
            if (context.signal.aborted) return { ok: false, cancelled: true };
            if (!result.ok) {
              if (timedOut) {
                recordExtensionError(
                  candidate.id,
                  "compaction",
                  `Compaction provider ${provider.name} exceeded ${EXTENSION_COMPACTION_TIMEOUT_MS} ms.`,
                );
              }
              return { ok: false };
            }
            if (typeof result.value !== "string") {
              recordExtensionError(
                candidate.id,
                "compaction",
                `Compaction provider ${provider.name} must return a non-empty string of at most ${MAX_EXTENSION_COMPACTION_SUMMARY_CHARS} characters.`,
              );
              return { ok: false };
            }
            const summary = formatCompactSummary(result.value);
            if (!summary || result.value.length > MAX_EXTENSION_COMPACTION_SUMMARY_CHARS) {
              recordExtensionError(
                candidate.id,
                "compaction",
                `Compaction provider ${provider.name} must return a non-empty string of at most ${MAX_EXTENSION_COMPACTION_SUMMARY_CHARS} characters.`,
              );
              return { ok: false };
            }
            return { ok: true, summary };
          } finally {
            clearTimeout(timeout);
            context.signal.removeEventListener("abort", abortFromCaller);
          }
        },
      });
    }
    for (const command of extension.registrations.commands) {
      if (isReservedOrvletSlashCommandName(command.name) || input.isCommandTaken?.(command.name) || commands.has(command.name)) {
        recordExtensionError(candidate.id, "load", `Command /${command.name} is already defined elsewhere and is not added.`);
        continue;
      }
      commands.set(command.name, {
        info: {
          name: command.name,
          description: command.description,
          ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
          extensionId: candidate.id,
        },
        extension,
        handler: command.handler,
      });
    }
  }

  return {
    port: {
      tools: () => tools,
      eventHandlers: () => eventHandlers,
      contextProviders: () => contextProviders,
      compactionProviders: () => compactionProviders,
      setInstructionSink: (sink) => {
        instructionSink.current = sink;
      },
    },
    commands: () => [...commands.values()].map((command) => command.info),
    modelProviders: () => modelProviders,
    async renderWidgets() {
      const views: ExtensionWidgetView[] = [];
      for (const { extension } of loaded) {
        const extensionId = extension.candidate.id;
        for (const widget of extension.registrations.widgets) {
          const base = { extensionId, name: widget.name, title: widget.name };
          const result = await extension.invoke<unknown>(
            "widget",
            widget.handler,
            [{ cwd: input.workspacePath, workspaceRoot: input.workspacePath, log: logFor(extensionId, input.logger) }],
            EXTENSION_WIDGET_TIMEOUT_MS,
          );
          if (!result.ok) {
            views.push({ ...base, error: result.message.slice(0, 500) });
            continue;
          }
          const value = result.value;
          const record = value !== null && typeof value === "object" && !Array.isArray(value)
            ? (value as { title?: unknown; markdown?: unknown })
            : undefined;
          const markdown = typeof value === "string" ? value : typeof record?.markdown === "string" ? record.markdown : undefined;
          const title = typeof record?.title === "string" && record.title.trim() ? record.title.trim().slice(0, 100) : widget.name;
          if (markdown === undefined) {
            recordExtensionError(extensionId, "widget", `Widget ${widget.name} returned no Markdown.`);
            views.push({ ...base, title, error: "The widget returned no Markdown." });
          } else if (markdown.length > EXTENSION_WIDGET_MAX_MARKDOWN_CHARS) {
            recordExtensionError(extensionId, "widget", `Widget ${widget.name} returned more than ${EXTENSION_WIDGET_MAX_MARKDOWN_CHARS} characters.`);
            views.push({ ...base, title, error: `The widget returned more than ${EXTENSION_WIDGET_MAX_MARKDOWN_CHARS} characters.` });
          } else {
            views.push({ ...base, title, markdown });
          }
        }
      }
      return views;
    },
    async resolveCommand(text, options) {
      const invocation = /^\/([^\s]+)(?:\s+([\s\S]*))?$/u.exec(text.trim());
      if (!invocation?.[1]) return undefined;
      const command = commands.get(invocation[1].toLowerCase());
      if (!command) return undefined;
      const result = await command.extension.invoke(
        "command",
        command.handler,
        [
          invocation[2]?.trim() ?? "",
          {
            cwd: input.workspacePath,
            workspaceRoot: input.workspacePath,
            sessionId: input.sessionId,
            log: logFor(command.info.extensionId, input.logger),
            ...(options?.signal ? { signal: options.signal } : {}),
          },
        ],
        EXTENSION_COMMAND_TIMEOUT_MS,
        options?.signal,
      );
      if (!result.ok) throw new Error(`/${command.info.name} failed: ${result.message}`);
      if (typeof result.value !== "string" || result.value.trim().length === 0) {
        throw new Error(`/${command.info.name} returned no prompt.`);
      }
      return result.value;
    },
    dispose() {
      for (const { extension } of loaded) extension.dispose();
    },
  };
}

function deepFreezeJson(value: unknown): void {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) deepFreezeJson(child);
  Object.freeze(value);
}


