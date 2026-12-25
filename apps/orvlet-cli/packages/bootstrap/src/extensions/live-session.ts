// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { hooksFor, recordExtensionError, track } from "./error-log.js";
import { describeError, loadExtension } from "./loader.js";
import { selectExtensions } from "./selection.js";
import type { Logger } from "@orvlet/contracts";
import type { ExtensionInstructionSink, ExtensionSessionInstructionsApi, RuntimeExtensionPort } from "@orvlet/core";
import type { ExtensionCandidate } from "./discovery.js";
import type { LoadedExtension } from "./loader.js";
import type { ModelProviderGrants, SelectionInput } from "./selection.js";

interface LiveInput extends SelectionInput {
  logger?: Logger;
}
interface LiveLoaded {
  extension: LoadedExtension;
  allowToolInterception: boolean;
  modelProviderGrants: ModelProviderGrants;
}
interface LiveSession {
  port: RuntimeExtensionPort;
  renderWidgets(): Promise<unknown>;
  commands(): unknown;
  resolveCommand(text: string, options?: { signal?: AbortSignal }): Promise<string | undefined>;
  modelProviders(): unknown;
  dispose(): void;
}

/**
 * The session of a task whose extensions follow Settings at its idle points (`port.refresh`): a disabled
 * extension's tools, commands and context disappear, and switching it back on restores exactly what it
 * registered; one enabled for the first time is loaded then. Event handlers captured when the task started stop
 * firing while their extension is off.
 */
export function createLiveExtensionSession<S extends LiveSession, L extends LiveLoaded, I extends LiveInput>(
  initial: readonly L[],
  input: I,
  createExtensionSession: (loaded: readonly L[], input: I) => S,
  options: {
    /** `orvlet.sessionInstructions` for an extension enabled after the task started. */
    sessionInstructionsFor?: (candidate: ExtensionCandidate) => Readonly<ExtensionSessionInstructionsApi>;
  } = {},
): S {
  const all: L[] = [...initial];
  let enabled = new Set(all.map(({ extension }) => extension.candidate.id));
  let current = createExtensionSession(all, input);
  const startHandlers = current.port.eventHandlers().map((handler) => ({
    ...handler,
    invoke: (payload: Record<string, unknown>, signal?: AbortSignal) =>
      enabled.has(handler.extensionId) ? handler.invoke(payload, signal) : Promise.resolve(undefined),
  }));
  async function refresh(): Promise<void> {
    try {
      const selection = await selectExtensions(input);
      const nowEnabled = new Set<string>();
      for (const selected of selection.extensions) {
        if (selected.status !== "loaded" || !selected.sources) continue;
        const id = selected.candidate.id;
        nowEnabled.add(id);
        if (all.some(({ extension }) => extension.candidate.id === id)) continue;
        const result = await loadExtension(selected.candidate, selected.sources, hooksFor(id, input.logger), {
          env: input.env,
          ...(options.sessionInstructionsFor
            ? { sessionInstructions: options.sessionInstructionsFor(selected.candidate) }
            : {}),
        });
        if (!result.ok) {
          recordExtensionError(id, "load", result.message);
          nowEnabled.delete(id);
          continue;
        }
        track(result.extension);
        all.push({ extension: result.extension, allowToolInterception: selected.allowToolInterception, modelProviderGrants: selected.modelProviderGrants } as L);
      }
      const unchanged = nowEnabled.size === enabled.size && [...nowEnabled].every((id) => enabled.has(id));
      if (unchanged) return;
      enabled = nowEnabled;
      current = createExtensionSession(
        all.filter(({ extension }) => enabled.has(extension.candidate.id)),
        input,
      );
    } catch (error) {
      input.logger?.warn("Extension enablement could not be read; the previous set stays", {
        event: "extensions.refresh.failed",
        module: "bootstrap.extensions",
        error: describeError(error),
      });
    }
  }
  return {
    port: {
      tools: () => current.port.tools(),
      eventHandlers: () => startHandlers,
      contextProviders: () => current.port.contextProviders(),
      compactionProviders: () => current.port.compactionProviders(),
      // The runtime's sink outlives a refresh: the new session set keeps the same store.
      setInstructionSink: (sink: ExtensionInstructionSink | undefined) => current.port.setInstructionSink?.(sink),
      refresh,
    },
    renderWidgets: () => current.renderWidgets(),
    commands: () => current.commands(),
    resolveCommand: (text: string, options?: { signal?: AbortSignal }) => current.resolveCommand(text, options),
    modelProviders: () => current.modelProviders(),
    dispose() {
      for (const { extension } of all) extension.dispose();
    },
  } as unknown as S;
}
