// `orvlet plugins create <directory>` (specs/plugin-creator.md): parses the argument and formats
// the result; the scaffold and its validation live in @orvlet/bootstrap.

import { resolve } from "node:path";
import { formatJson } from "@orvlet/core";
import type { GlobalOptions, RunContext } from "@orvlet/shared-types";
import { formatDiagnosticJson, formatDiagnosticLines, writeWarnings } from "./plugins-command-format.js";
import { baseOptions, resolveDep, type PluginsCommandDependencies } from "./plugins-command-shared.js";

export async function runPluginsCreateCommand(
  ctx: RunContext,
  options: GlobalOptions,
  deps: PluginsCommandDependencies,
  directory: string,
): Promise<number> {
  const base = baseOptions(deps);
  const result = await (await resolveDep(deps, "createPluginScaffold"))({
    ...base,
    directory: resolve(base.workingDirectory, directory),
  });
  if (options.json) {
    ctx.stdout.write(formatJson({ ...result, diagnostics: result.diagnostics.map(formatDiagnosticJson) }));
    return result.ok ? 0 : 1;
  }
  if (!result.ok) {
    ctx.stderr.write(`Created ${result.directory}, but the plugin is invalid:\n${formatDiagnosticLines(result.diagnostics)}`);
    return 1;
  }
  ctx.stdout.write(
    [
      `Created plugin ${result.plugin} in the local development marketplace ${result.marketplace}: ${result.directory}`,
      ...result.files.map((file) => `  ${file}`),
      "Plugin manifest is valid. Try it with:",
      ...result.next.map((command) => `  ${command}`),
      "",
    ].join("\n"),
  );
  writeWarnings(ctx, result.diagnostics);
  return 0;
}
