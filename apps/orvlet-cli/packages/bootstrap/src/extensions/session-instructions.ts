// The `orvlet.sessionInstructions` API a plugin extension receives
// (specs/plugin-keyed-instructions.md): the plugin adds, updates and removes named entries in the
// task's per-session store. The runtime binds its store when the task starts; this module only
// scopes the call to one plugin and turns misuse into a sentence.
import type { ExtensionInstructionSink, ExtensionSessionInstructionsApi } from "@orvlet/core";
import type { ExtensionCandidate } from "./discovery.js";

/** One holder per task, shared by every plugin extension and by the live extension session. */
export interface ExtensionInstructionSinkHolder {
  current?: ExtensionInstructionSink;
}

export function createExtensionInstructionSinkHolder(): ExtensionInstructionSinkHolder {
  return {};
}

/**
 * A user or project extension is refused with a sentence; a call made while no task is running is
 * not buffered. Two extensions of one plugin share the plugin's entries and limits.
 */
export function createSessionInstructionApi(
  candidate: ExtensionCandidate,
  sink: ExtensionInstructionSinkHolder,
): Readonly<ExtensionSessionInstructionsApi> {
  const pluginId = candidate.source === "plugin" ? candidate.pluginId : undefined;
  if (!pluginId) {
    return Object.freeze({
      set: () => "Only an extension from a plugin can set session instructions.",
      remove: () => false,
    });
  }
  return Object.freeze({
    set(key: unknown, text: unknown): string | undefined {
      if (typeof key !== "string" || typeof text !== "string") {
        return "setSessionInstruction() takes a string key and string text.";
      }
      if (!sink.current) return "The task session is not running.";
      return sink.current.set(pluginId, key, text);
    },
    remove(key: unknown): boolean {
      if (typeof key !== "string" || !sink.current) return false;
      return sink.current.remove(pluginId, key);
    },
  });
}
