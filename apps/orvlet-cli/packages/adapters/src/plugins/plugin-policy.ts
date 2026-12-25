import { join } from "node:path";
import { HookEventName as HookEventNameValue } from "@orvlet/contracts";

export const ORVLET_MANIFEST_PATH = join(".orvlet-plugin", "plugin.json");
export const CLAUDE_MANIFEST_PATH = join(".claude-plugin", "plugin.json");
export const CODEX_MANIFEST_PATH = join(".codex-plugin", "plugin.json");
export const DEFAULT_VERSION = "0.0.0";
export const FIRST_PLUGIN_PRIORITY = 1_000;
export const PRIORITY_STEP = 10;
export const PLUGIN_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;
// lspServers is runnable: the LSP adapter reads it when a language server is needed (specs/lsp.md).
export const UNSUPPORTED_COMPONENT_KEYS = ["channels", "outputStyles", "settings"] as const;
export const SUPPORTED_HOOK_EVENTS = new Set<string>(Object.values(HookEventNameValue));
