// Importing from the @orvlet/core root barrel lets esbuild track modules with top-level side effects, such as the agent/tool modules,
// the Bash registry, subagent, and runtime, which join the official plugins. Browser Publishing is only exposed through a subpath.
import { setupBrowserRuntime as setupCoreBrowserRuntime } from "@orvlet/core/browser-client";
import { readNodeReplBrowserRuntimeBridge } from "@orvlet/node-repl-host/runtime-bridge";

export async function setupBrowserRuntime(input: {
  globals: Record<PropertyKey, unknown>;
}): Promise<void> {
  const bridge = readNodeReplBrowserRuntimeBridge(input.globals);
  bridge.assertAvailable();
  setupCoreBrowserRuntime({
    globals: input.globals as Record<string, unknown>,
    transport: bridge,
    documentationRoot: bridge.documentationRoot,
    assertAvailable: bridge.assertAvailable,
  });
}
