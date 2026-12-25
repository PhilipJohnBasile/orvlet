// Pi's own catalog (row 3115): models and thinking levels from `get_available_models` / `get_state`, skills and
// commands from `get_commands`, the folder-trust choice, and the mapping of Pi's extension dialogs to composer
// questions. Pure: nothing here calls a model or reads Pi's credentials.
import type { ExternalAgentCommandInfo, ExternalAgentElicitationAnswer, ExternalAgentOption, ExternalAgentToolKind } from "@orvlet/contracts";
import { asRecord } from "./acp-wire.js";

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export interface PiModel {
  provider: string;
  id: string;
  name: string;
  reasoning: boolean;
  /** Thinking levels this model supports (the keys of its `thinkingLevelMap` that are not null). */
  levels: string[];
}

export interface PiCommand extends ExternalAgentCommandInfo {
  /** Pi's own source label: `skill`, `extension` or `prompt`. */
  source: string;
}

export interface PiCatalog {
  models: PiModel[];
  commands: PiCommand[];
  current?: { provider: string; modelId: string; thinking?: string };
}

function modelFrom(value: unknown): PiModel | undefined {
  const model = asRecord(value);
  const id = text(model.id);
  const provider = text(model.provider);
  if (!id || !provider) return undefined;
  const map = asRecord(model.thinkingLevelMap);
  // A reasoning model with its own `thinkingLevelMap` offers its non-null levels; without a map Pi's standard levels apply.
  const mapped = Object.entries(map).filter(([, value]) => value !== null && value !== undefined).map(([level]) => level);
  const levels = model.reasoning !== true ? [] : Object.keys(map).length > 0 ? mapped : ["off", "minimal", "low", "medium", "high"];
  return { provider, id, name: text(model.name) ?? id, reasoning: model.reasoning === true, levels };
}

/** Reads Pi's three answers. A skill `skill:x` is listed as `$x` (the composer's skill menu); other commands keep their name. */
export function piCatalogFrom(state: Record<string, unknown>, models: Record<string, unknown>, commands: Record<string, unknown>): PiCatalog {
  const list = (Array.isArray(models.models) ? models.models : []).map(modelFrom).filter((m): m is PiModel => m !== undefined);
  const current = modelFrom(state.model);
  // The running model is always offered, even when Pi's list omits it.
  if (current && !list.some((m) => m.provider === current.provider && m.id === current.id)) list.unshift(current);
  const cmds: PiCommand[] = (Array.isArray(commands.commands) ? commands.commands : [])
    .map(asRecord)
    .flatMap((c) => {
      const name = text(c.name);
      if (!name) return [];
      const source = text(c.source) ?? "extension";
      const skill = source === "skill" && name.startsWith("skill:");
      const scope = text(asRecord(c.sourceInfo).scope);
      return [{ name: skill ? `$${name.slice("skill:".length)}` : name, description: text(c.description) ?? "", source: scope === "project" && skill ? "project" : source }];
    });
  return { models: list, commands: cmds, ...(current ? { current: { provider: current.provider, modelId: current.id, ...(text(state.thinkingLevel) ? { thinking: text(state.thinkingLevel)! } : {}) } } : {}) };
}

export const piModelKey = (m: { provider: string; id: string }) => `${m.provider}/${m.id}`;

/** Model, thinking level and (only when the folder has its own `.pi` files) the folder-trust choice. */
export function piOptionsFrom(catalog: PiCatalog, selected: { model?: string; thinking?: string; trust?: string }, trustable: boolean): ExternalAgentOption[] {
  const options: ExternalAgentOption[] = [];
  const currentKey = selected.model ?? (catalog.current ? `${catalog.current.provider}/${catalog.current.modelId}` : undefined);
  if (catalog.models.length > 0 && currentKey) {
    options.push({
      id: "model",
      name: "Model",
      category: "model",
      currentValue: currentKey,
      values: catalog.models.map((m) => ({ id: piModelKey(m), name: m.name, description: m.provider })),
      allowCustom: true,
    });
    const model = catalog.models.find((m) => piModelKey(m) === currentKey);
    if (model && model.levels.length > 0) {
      const wanted = selected.thinking ?? catalog.current?.thinking;
      options.push({
        id: "thinking",
        name: "Thinking level",
        category: "thought_level",
        currentValue: wanted && model.levels.includes(wanted) ? wanted : model.levels.includes("medium") ? "medium" : model.levels[0]!,
        values: model.levels.map((level) => ({ id: level, name: level })),
      });
    }
  }
  if (trustable) {
    options.push({
      id: "trust",
      name: "Folder trust",
      category: "other",
      currentValue: selected.trust === "approve" ? "approve" : "ignore",
      description: "Pi loads this folder's own .pi files (extensions, skills, settings) only when you trust the folder.",
      values: [{ id: "ignore", name: "Ignore project files" }, { id: "approve", name: "Trust this folder" }],
    });
  }
  return options;
}

export function piTrustNotice(trustable: boolean, approved: boolean): string | undefined {
  if (!trustable) return undefined;
  return approved
    ? "Pi loads this folder's own .pi files because you trusted the folder."
    : "Pi is not loading this folder's own .pi files (extensions, skills, settings) because the folder is not trusted. Choose \"Trust this folder\" in the task options to load them.";
}

/** A leading `$name` that names a listed skill becomes Pi's `/skill:name`; anything else is sent as typed. */
export function piPromptFor(message: string, commands: readonly PiCommand[]): string {
  const match = /^\$([A-Za-z0-9._:-]+)(?=\s|$)/u.exec(message);
  if (!match) return message;
  const known = commands.some((command) => command.name === `$${match[1]}`);
  return known ? `/skill:${match[1]}${message.slice(match[0].length)}` : message;
}

export interface PiDialog {
  message: string;
  schema: Record<string, unknown>;
  field: "confirmed" | "value";
}

/** Pi's `confirm`, `select`, `input` and `editor` extension dialogs as one-field composer questions. */
export function piDialogFor(request: Record<string, unknown>): PiDialog | undefined {
  const method = text(request.method);
  const title = text(request.title) ?? "Pi asks";
  const detail = text(request.message);
  const message = detail ? `${title}\n${detail}` : title;
  if (method === "confirm") {
    return { message, field: "confirmed", schema: { type: "object", properties: { confirmed: { type: "boolean", title } }, required: ["confirmed"] } };
  }
  if (method === "select") {
    const choices = (Array.isArray(request.options) ? request.options : []).filter((o): o is string => typeof o === "string").slice(0, 100);
    if (choices.length === 0) return undefined;
    return { message, field: "value", schema: { type: "object", properties: { value: { type: "string", title, enum: choices } }, required: ["value"] } };
  }
  if (method === "input" || method === "editor") {
    const prefill = text(request.prefill);
    return { message, field: "value", schema: { type: "object", properties: { value: { type: "string", title, ...(prefill ? { default: prefill } : {}) } }, required: ["value"] } };
  }
  return undefined;
}

/** The `extension_ui_response` body for the user's answer to a dialog. */
export function piDialogResponse(dialog: PiDialog, answer: ExternalAgentElicitationAnswer): Record<string, unknown> {
  if (answer.action !== "accept") return dialog.field === "confirmed" ? { confirmed: false } : { cancelled: true };
  const value = answer.content[dialog.field];
  if (dialog.field === "confirmed") return { confirmed: value === true };
  return typeof value === "string" ? { value } : { cancelled: true };
}

/** The menu state after the agent changed its own model or thinking level: what Pi's `get_state` now says wins over earlier choices. */
export function piAfterAgentChange(catalog: PiCatalog, selected: Record<string, string>, state: Record<string, unknown>, level?: string) {
  const read = piCatalogFrom(state, {}, {});
  const now = read.current;
  if (!now) return undefined;
  const key = `${now.provider}/${now.modelId}`;
  const models = catalog.models.some((m) => piModelKey(m) === key) ? catalog.models : [...catalog.models, ...read.models];
  return { catalog: { ...catalog, models, current: { ...now, ...(level ? { thinking: level } : {}) } }, selected: { ...selected, model: key, ...(level ? { thinking: level } : {}) } };
}

// Tool display preserves empty strings exactly as the RPC driver did before extraction.
const toolText = (value: unknown): string | undefined => typeof value === "string" ? value : undefined;

export function piToolKind(tool: string): ExternalAgentToolKind {
  switch (tool) {
    case "read":
    case "ls":
      return "read";
    case "grep":
    case "find":
      return "search";
    case "edit":
    case "write":
      return "edit";
    case "bash":
      return "execute";
    default:
      return "other";
  }
}

export function piToolTitle(tool: string, args: Record<string, unknown>): string {
  const path = toolText(args.path) ?? toolText(args.file_path);
  if (tool === "bash") return toolText(args.command) ?? "Run command";
  return path ? `${tool} ${path}` : tool;
}

export function piToolResultText(result: unknown): string {
  const content = asRecord(result).content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (asRecord(part).type === "text" ? (toolText(asRecord(part).text) ?? "") : "")).filter(Boolean).join("\n");
}
