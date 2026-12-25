// Safe mode for one app instance (specs/safe-mode.md; ledger row 1650): extensions, plugins, hooks,
// skills, MCP servers and custom instructions are not loaded. Providers, permissions, tools,
// sessions and every saved file stay as they are; nothing is written.
import type { ContextSourcePort, PluginLoadOutcome } from "@orvlet/contracts";
import { isSafeModeEnv } from "@orvlet/shared/safe-mode";
import type { OrvletAppOptions } from "./types.js";

export function isAppSafeMode(options: Pick<OrvletAppOptions, "safeMode" | "env">): boolean {
  return options.safeMode === true || isSafeModeEnv(options.env ?? process.env);
}

/** No plugin is discovered or loaded: no plugin commands, skills, hooks, MCP servers or extensions. */
export function safeModePluginOutcome(): PluginLoadOutcome {
  return { commandRoots: [], diagnostics: [], hooks: {}, mcpServers: {}, plugins: [], skillRoots: [] };
}

/**
 * The task's context without the user's and project's instruction files (AGENTS.md and the
 * like) or a promoted harness (row 1596): the working folder, environment and project facts stay, and no nested lookup runs.
 */
export function safeModeContextSourcePort(port: ContextSourcePort): ContextSourcePort {
  return {
    async resolveContextSources(request, options) {
      const {
        userInstructions: _skipped,
        promotedHarness: _skippedHarness,
        ...snapshot
      } = await port.resolveContextSources(request, options);
      return snapshot;
    },
  };
}
