// What an extension registers through the API it receives (specs/extensions.md, "The API"), with
// the validation of every registration.
import type { ExtensionSessionInstructionsApi, ExtensionToolRating } from "@orvlet/core";
import { EXTENSION_EVENT_NAMES, type ExtensionEventName } from "@orvlet/core";
import { EXTENSION_MODEL_ID_REGEX, EXTENSION_MODEL_PROVIDER_LOCAL_ID_REGEX } from "@orvlet/shared";
import type { ExtensionCandidate } from "./discovery.js";
import type { ExtensionDatabaseApi } from "./plugin-database.js";

export const EXTENSION_TOOL_DEFAULT_TIMEOUT_MS = 60_000;
const EXTENSION_TOOL_MAX_TIMEOUT_MS = 300_000;
const TOOL_NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u;
const COMMAND_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/u;
const PROVIDER_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,63}$/u;
const MAX_DESCRIPTION_CHARS = 2_000;
const MAX_REGISTRATIONS = 100;
const RATINGS: ReadonlySet<string> = new Set(["read", "write", "exec"]);

export interface ExtensionToolRegistration {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  rating: ExtensionToolRating;
  timeoutMs: number;
  handler: (...args: unknown[]) => unknown;
}

export interface ExtensionCommandRegistration {
  name: string;
  description: string;
  argumentHint?: string;
  handler: (...args: unknown[]) => unknown;
}

export interface ExtensionEventRegistration {
  event: ExtensionEventName;
  handler: (...args: unknown[]) => unknown;
}

export interface ExtensionContextProviderRegistration {
  name: string;
  handler: (...args: unknown[]) => unknown;
}

export interface ExtensionCompactionProviderRegistration {
  name: string;
  handler: (...args: unknown[]) => unknown;
}

/** An HTTP route of a plugin extension (specs/plugin-surfaces.md, "HTTP routes"). */
export interface ExtensionRouteRegistration {
  method: "GET" | "POST";
  path: string;
  maxBodyBytes: number;
  handler: (...args: unknown[]) => unknown;
}

/** One model of an extension model provider (specs/extensions-model-providers.md, "Registration"). */
export interface ExtensionModelRegistration {
  id: string;
  title: string;
  contextWindow: number;
  maxOutputTokens: number;
  tools: boolean;
  images: boolean;
}

/** A model provider whose replies the extension produces (specs/extensions-model-providers.md). */
export interface ExtensionModelProviderRegistration {
  id: string;
  title: string;
  models: ExtensionModelRegistration[];
  stream: (...args: unknown[]) => unknown;
}
export const EXTENSION_MODEL_PROVIDERS_MAX_PER_EXTENSION = 4;
export const EXTENSION_MODEL_PROVIDER_MAX_MODELS = 32;
const MODEL_CONTEXT_WINDOW_MIN = 1_024;
const MODEL_CONTEXT_WINDOW_MAX = 10_000_000;
const MODEL_MAX_OUTPUT_TOKENS_MAX = 1_000_000;
const MODEL_TITLE_MAX_CHARS = 80;

/** A status widget (specs/extensions.md, "Widgets"): Markdown rendered on demand in the status bar. */
export interface ExtensionWidgetRegistration {
  name: string;
  handler: (...args: unknown[]) => unknown;
}
export const EXTENSION_WIDGETS_MAX_PER_EXTENSION = 4;

export const PLUGIN_ROUTE_DEFAULT_MAX_BODY_BYTES = 256 * 1024;
export const PLUGIN_ROUTE_MAX_BODY_BYTES = 1024 * 1024;
export const PLUGIN_ROUTE_MAX_PER_PLUGIN = 16;
const ROUTE_PATH_PATTERN = /^\/[a-z0-9/_.-]{1,100}$/u;

export interface ExtensionRegistrations {
  tools: ExtensionToolRegistration[];
  commands: ExtensionCommandRegistration[];
  events: ExtensionEventRegistration[];
  contextProviders: ExtensionContextProviderRegistration[];
  compactionProviders: ExtensionCompactionProviderRegistration[];
  routes: ExtensionRouteRegistration[];
  widgets: ExtensionWidgetRegistration[];
  modelProviders: ExtensionModelProviderRegistration[];
}

export function emptyRegistrations(): ExtensionRegistrations {
  return {
    tools: [],
    commands: [],
    events: [],
    contextProviders: [],
    compactionProviders: [],
    routes: [],
    widgets: [],
    modelProviders: [],
  };
}

/** The `orvlet` object an extension's default export receives. */
export function createExtensionApi(input: {
  candidate: ExtensionCandidate;
  registrations: ExtensionRegistrations;
  isActivated: () => boolean;
  log: (...values: unknown[]) => void;
  /** `orvlet.database` (plugin extensions; specs/plugin-surfaces.md, "Plugin database"). */
  database: Readonly<ExtensionDatabaseApi>;
  /** `orvlet.sessionInstructions` (plugin extensions; specs/plugin-keyed-instructions.md). */
  sessionInstructions: Readonly<ExtensionSessionInstructionsApi>;
}) {
  const { candidate, registrations, isActivated, log, database, sessionInstructions } = input;
  const assertRegistering = (what: string) => {
    if (isActivated()) throw new Error(`${what} is only possible while the extension loads.`);
    const total =
      registrations.tools.length +
      registrations.commands.length +
      registrations.events.length +
      registrations.contextProviders.length +
      registrations.compactionProviders.length +
      registrations.routes.length +
      registrations.widgets.length +
      registrations.modelProviders.length;
    if (total >= MAX_REGISTRATIONS) throw new Error(`An extension may register at most ${MAX_REGISTRATIONS} things.`);
  };

  const api = Object.freeze({
    registerTool: (definition: unknown) => {
      assertRegistering("registerTool");
      registrations.tools.push(validateTool(definition, registrations.tools));
    },
    registerCommand: (name: unknown, definition: unknown) => {
      assertRegistering("registerCommand");
      registrations.commands.push(validateCommand(name, definition, registrations.commands));
    },
    on: (event: unknown, handler: unknown) => {
      assertRegistering("on");
      if (typeof event !== "string" || !(EXTENSION_EVENT_NAMES as readonly string[]).includes(event)) {
        throw new TypeError(`on(): unknown event "${String(event)}". Events: ${EXTENSION_EVENT_NAMES.join(", ")}.`);
      }
      if (typeof handler !== "function") throw new TypeError(`on("${event}"): the handler must be a function.`);
      registrations.events.push({ event: event as ExtensionEventName, handler: handler as (...args: unknown[]) => unknown });
    },
    registerContextProvider: (name: unknown, handler: unknown) => {
      assertRegistering("registerContextProvider");
      if (typeof name !== "string" || !PROVIDER_NAME_PATTERN.test(name)) {
        throw new TypeError("registerContextProvider(): the name must be 1-64 letters, digits, spaces, '.', '_' or '-'.");
      }
      if (typeof handler !== "function") throw new TypeError("registerContextProvider(): the handler must be a function.");
      if (registrations.contextProviders.some((provider) => provider.name === name)) {
        throw new TypeError(`registerContextProvider(): "${name}" is already registered.`);
      }
      registrations.contextProviders.push({ name, handler: handler as (...args: unknown[]) => unknown });
    },
    registerCompactionProvider: (name: unknown, handler: unknown) => {
      assertRegistering("registerCompactionProvider");
      if (typeof name !== "string" || !PROVIDER_NAME_PATTERN.test(name)) {
        throw new TypeError("registerCompactionProvider(): the name must be 1-64 letters, digits, spaces, '.', '_' or '-'.");
      }
      if (typeof handler !== "function") throw new TypeError("registerCompactionProvider(): the handler must be a function.");
      if (registrations.compactionProviders.length > 0) {
        throw new TypeError("registerCompactionProvider(): an extension may register only one compaction provider.");
      }
      registrations.compactionProviders.push({ name, handler: handler as (...args: unknown[]) => unknown });
    },
    registerWidget: (name: unknown, handler: unknown) => {
      assertRegistering("registerWidget");
      if (typeof name !== "string" || !PROVIDER_NAME_PATTERN.test(name)) {
        throw new TypeError("registerWidget(): the name must be 1-64 letters, digits, spaces, '.', '_' or '-'.");
      }
      if (typeof handler !== "function") throw new TypeError("registerWidget(): the handler must be a function.");
      if (registrations.widgets.some((widget) => widget.name === name)) {
        throw new TypeError(`registerWidget(): "${name}" is already registered.`);
      }
      if (registrations.widgets.length >= EXTENSION_WIDGETS_MAX_PER_EXTENSION) {
        throw new TypeError(`registerWidget(): an extension may register at most ${EXTENSION_WIDGETS_MAX_PER_EXTENSION} widgets.`);
      }
      registrations.widgets.push({ name, handler: handler as (...args: unknown[]) => unknown });
    },
    registerModelProvider: (definition: unknown) => {
      assertRegistering("registerModelProvider");
      registrations.modelProviders.push(validateModelProvider(definition, registrations.modelProviders));
    },
    registerRoute: (definition: unknown) => {
      assertRegistering("registerRoute");
      if (candidate.source !== "plugin") {
        throw new TypeError("registerRoute(): only extensions from a plugin can serve HTTP routes.");
      }
      registrations.routes.push(validateRoute(definition, registrations.routes));
    },
    database,
    sessionInstructions,
    log,
    extension: Object.freeze({ id: candidate.id, name: candidate.name, source: candidate.source }),
  });
  return api;
}

export function validateTool(definition: unknown, existing: readonly ExtensionToolRegistration[]): ExtensionToolRegistration {
  if (!isRecord(definition)) throw new TypeError("registerTool(): pass { name, description, inputSchema, rating, handler }.");
  const { name, description, inputSchema, rating, handler, timeoutMs } = definition;
  if (typeof name !== "string" || !TOOL_NAME_PATTERN.test(name)) {
    throw new TypeError("registerTool(): name must start with a letter and use letters, digits, '_' or '-' (at most 64).");
  }
  if (existing.some((tool) => tool.name === name)) throw new TypeError(`registerTool(): "${name}" is already registered.`);
  if (typeof description !== "string" || description.trim().length === 0) {
    throw new TypeError(`registerTool("${name}"): a description is required.`);
  }
  if (typeof rating !== "string" || !RATINGS.has(rating)) {
    throw new TypeError(`registerTool("${name}"): rating must be "read", "write" or "exec".`);
  }
  if (typeof handler !== "function") throw new TypeError(`registerTool("${name}"): handler must be a function.`);
  let schema: Record<string, unknown> = { type: "object", properties: {} };
  if (inputSchema !== undefined) {
    if (!isRecord(inputSchema) || (inputSchema.type !== undefined && inputSchema.type !== "object")) {
      throw new TypeError(`registerTool("${name}"): inputSchema must be a JSON Schema object with type "object".`);
    }
    try {
      schema = JSON.parse(JSON.stringify(inputSchema)) as Record<string, unknown>;
    } catch {
      throw new TypeError(`registerTool("${name}"): inputSchema must be JSON.`);
    }
  }
  const timeout =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs)
      ? Math.min(EXTENSION_TOOL_MAX_TIMEOUT_MS, Math.max(1_000, Math.trunc(timeoutMs)))
      : EXTENSION_TOOL_DEFAULT_TIMEOUT_MS;
  return {
    name,
    description: description.trim().slice(0, MAX_DESCRIPTION_CHARS),
    inputSchema: schema,
    rating: rating as ExtensionToolRating,
    timeoutMs: timeout,
    handler: handler as (...args: unknown[]) => unknown,
  };
}

export function validateModelProvider(
  definition: unknown,
  existing: readonly ExtensionModelProviderRegistration[],
): ExtensionModelProviderRegistration {
  if (!isRecord(definition)) throw new TypeError("registerModelProvider(): pass { id, title, models, stream }.");
  const { id, title, models, stream } = definition;
  if (typeof id !== "string" || !EXTENSION_MODEL_PROVIDER_LOCAL_ID_REGEX.test(id)) {
    throw new TypeError("registerModelProvider(): id must use lowercase letters, digits, '_' or '-' (at most 48).");
  }
  if (existing.some((provider) => provider.id === id)) {
    throw new TypeError(`registerModelProvider(): "${id}" is already registered.`);
  }
  if (existing.length >= EXTENSION_MODEL_PROVIDERS_MAX_PER_EXTENSION) {
    throw new TypeError(
      `registerModelProvider(): an extension may register at most ${EXTENSION_MODEL_PROVIDERS_MAX_PER_EXTENSION} model providers.`,
    );
  }
  const providerTitle = typeof title === "string" ? title.trim() : "";
  if (!providerTitle || providerTitle.length > MODEL_TITLE_MAX_CHARS) {
    throw new TypeError(`registerModelProvider("${id}"): title must be 1-${MODEL_TITLE_MAX_CHARS} characters.`);
  }
  if (typeof stream !== "function") throw new TypeError(`registerModelProvider("${id}"): stream must be a function.`);
  if (!Array.isArray(models) || models.length === 0 || models.length > EXTENSION_MODEL_PROVIDER_MAX_MODELS) {
    throw new TypeError(
      `registerModelProvider("${id}"): models must list 1-${EXTENSION_MODEL_PROVIDER_MAX_MODELS} models.`,
    );
  }
  const validated: ExtensionModelRegistration[] = [];
  for (const model of models as unknown[]) {
    const entry = validateModel(id, model);
    if (validated.some((candidate) => candidate.id === entry.id)) {
      throw new TypeError(`registerModelProvider("${id}"): the model "${entry.id}" is listed twice.`);
    }
    validated.push(entry);
  }
  return { id, title: providerTitle, models: validated, stream: stream as (...args: unknown[]) => unknown };
}

function validateModel(providerId: string, model: unknown): ExtensionModelRegistration {
  if (!isRecord(model)) {
    throw new TypeError(`registerModelProvider("${providerId}"): each model is { id, contextWindow, maxOutputTokens }.`);
  }
  const { id, title, contextWindow, maxOutputTokens, capabilities } = model;
  if (typeof id !== "string" || !EXTENSION_MODEL_ID_REGEX.test(id)) {
    throw new TypeError(
      `registerModelProvider("${providerId}"): a model id must start with a letter or digit and use letters, digits, '.', '_', ':' or '-' (at most 128).`,
    );
  }
  let modelTitle = id.slice(0, MODEL_TITLE_MAX_CHARS);
  if (title !== undefined) {
    const trimmed = typeof title === "string" ? title.trim() : "";
    if (!trimmed || trimmed.length > MODEL_TITLE_MAX_CHARS) {
      throw new TypeError(`registerModelProvider("${providerId}"): the title of "${id}" must be 1-${MODEL_TITLE_MAX_CHARS} characters.`);
    }
    modelTitle = trimmed;
  }
  if (!isIntegerIn(contextWindow, MODEL_CONTEXT_WINDOW_MIN, MODEL_CONTEXT_WINDOW_MAX)) {
    throw new TypeError(
      `registerModelProvider("${providerId}"): contextWindow of "${id}" must be an integer from ${MODEL_CONTEXT_WINDOW_MIN} to ${MODEL_CONTEXT_WINDOW_MAX}.`,
    );
  }
  if (!isIntegerIn(maxOutputTokens, 1, MODEL_MAX_OUTPUT_TOKENS_MAX)) {
    throw new TypeError(
      `registerModelProvider("${providerId}"): maxOutputTokens of "${id}" must be an integer from 1 to ${MODEL_MAX_OUTPUT_TOKENS_MAX}.`,
    );
  }
  let tools = true;
  let images = false;
  if (capabilities !== undefined) {
    if (!isRecord(capabilities)) {
      throw new TypeError(`registerModelProvider("${providerId}"): capabilities of "${id}" must be { tools?, images? }.`);
    }
    for (const [key, value] of Object.entries(capabilities)) {
      if ((key !== "tools" && key !== "images") || typeof value !== "boolean") {
        throw new TypeError(
          `registerModelProvider("${providerId}"): capabilities of "${id}" may only set tools and images to true or false.`,
        );
      }
    }
    if (typeof capabilities.tools === "boolean") tools = capabilities.tools;
    if (typeof capabilities.images === "boolean") images = capabilities.images;
  }
  return {
    id,
    title: modelTitle,
    contextWindow: contextWindow as number,
    maxOutputTokens: maxOutputTokens as number,
    tools,
    images,
  };
}

function isIntegerIn(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

export function validateRoute(
  definition: unknown,
  existing: readonly ExtensionRouteRegistration[],
): ExtensionRouteRegistration {
  if (!isRecord(definition)) throw new TypeError("registerRoute(): pass { method, path, handler }.");
  const { method, path, handler, maxBodyBytes } = definition;
  if (method !== "GET" && method !== "POST") throw new TypeError('registerRoute(): method must be "GET" or "POST".');
  if (typeof path !== "string" || !ROUTE_PATH_PATTERN.test(path) || path.includes("..") || path.includes("//")) {
    throw new TypeError("registerRoute(): path must be / followed by 1-100 of a-z, 0-9, /, _, . or - (no .. or //).");
  }
  if (typeof handler !== "function") throw new TypeError(`registerRoute("${path}"): handler must be a function.`);
  if (existing.some((route) => route.method === method && route.path === path)) {
    throw new TypeError(`registerRoute(): ${method} ${path} is already registered.`);
  }
  if (existing.length >= PLUGIN_ROUTE_MAX_PER_PLUGIN) {
    throw new TypeError(`registerRoute(): at most ${PLUGIN_ROUTE_MAX_PER_PLUGIN} routes.`);
  }
  const limit =
    typeof maxBodyBytes === "number" && Number.isFinite(maxBodyBytes)
      ? Math.min(PLUGIN_ROUTE_MAX_BODY_BYTES, Math.max(0, Math.trunc(maxBodyBytes)))
      : PLUGIN_ROUTE_DEFAULT_MAX_BODY_BYTES;
  return { method, path, maxBodyBytes: limit, handler: handler as (...args: unknown[]) => unknown };
}

export function validateCommand(
  name: unknown,
  definition: unknown,
  existing: readonly ExtensionCommandRegistration[],
): ExtensionCommandRegistration {
  if (typeof name !== "string" || !COMMAND_NAME_PATTERN.test(name)) {
    throw new TypeError("registerCommand(): the name must use lowercase letters, digits, '_' or '-' (at most 48), without '/'.");
  }
  if (existing.some((command) => command.name === name)) throw new TypeError(`registerCommand(): /${name} is already registered.`);
  if (!isRecord(definition) || typeof definition.handler !== "function") {
    throw new TypeError(`registerCommand("${name}"): pass { description, handler }.`);
  }
  const description = typeof definition.description === "string" ? definition.description.trim() : "";
  if (!description) throw new TypeError(`registerCommand("${name}"): a description is required.`);
  return {
    name,
    description: description.slice(0, 300),
    ...(typeof definition.argumentHint === "string" && definition.argumentHint.trim()
      ? { argumentHint: definition.argumentHint.trim().slice(0, 100) }
      : {}),
    handler: definition.handler as (...args: unknown[]) => unknown,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
