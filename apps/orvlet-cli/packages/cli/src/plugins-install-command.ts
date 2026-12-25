import { formatJson } from "@orvlet/core";
import type { GlobalOptions, RunContext } from "@orvlet/shared-types";
import type { OrvletPluginInstallData } from "@orvlet/bootstrap";
import { createInterface } from "node:readline/promises";
import {
  formatDiagnosticJson,
  formatDiagnosticLines,
  formatInstalledPluginJson,
  writeWarnings,
} from "./plugins-command-format.js";
import {
  ambiguousPluginError,
  baseOptions,
  hasErrors,
  resolveDep,
  resolveLoadedPluginId,
  resolveScope,
  splitPluginIdentifier,
  type PluginsCommandDependencies,
  type PluginsCommandFlags,
} from "./plugins-command-shared.js";

export async function runPluginsInstallCommand(
  ctx: RunContext,
  options: GlobalOptions,
  deps: PluginsCommandDependencies,
  flags: PluginsCommandFlags,
  identifier: string,
): Promise<number> {
  const scope = resolveScope(flags.scope) ?? "user";
  const base = baseOptions(deps);
  const { name } = splitPluginIdentifier(identifier);
  let { marketplace } = splitPluginIdentifier(identifier);
  if (!marketplace) {
    const overview = (await resolveDep(deps, "getPluginsOverview"))(base);
    const matches = overview.availablePlugins.filter((plugin) => plugin.name === name);
    if (matches.length > 1) throw ambiguousPluginError(matches.map((plugin) => plugin.id));
    if (matches.length === 0 || !matches[0]) {
      throw new Error(`Plugin not found in any marketplace: ${name}`);
    }
    marketplace = matches[0].marketplace;
  }
  const installPlugin = await resolveDep(deps, "installPlugin");
  const request = {
    ...base,
    marketplace,
    pluginName: name,
    scope,
  };
  const preview = await installPlugin({ ...request, reviewContent: true });
  if (!preview.contentReview) {
    ctx.stderr.write(`The Host did not return a content review for ${name}@${marketplace}. Nothing was installed.\n`);
    return reportReviewNotAccepted(ctx, options, `${name}@${marketplace}`, undefined, preview.diagnostics, "review-unavailable");
  }
  writePluginContentReview(ctx, preview.contentReview);
  // specs/plugin-sources.md, "Dependency consent": only a plugin that declares dependencies gets the step.
  const dependencyIds = (preview.dependencyClosure ?? []).filter((id) => id !== `${name}@${marketplace}`);
  if (!(await acknowledgePluginContentReview(ctx, `${name}@${marketplace}`, preview.contentReview, dependencyIds))) {
    return reportReviewNotAccepted(ctx, options, `${name}@${marketplace}`, preview.contentReview, preview.diagnostics, "not-approved");
  }
  const result = await installPlugin({ ...request, contentReviewId: preview.contentReview.reviewId });
  return reportInstallOutcome(ctx, options, result, `${name}@${marketplace}`);
}

function writePluginContentReview(ctx: RunContext, report: NonNullable<OrvletPluginInstallData["contentReview"]>): void {
  const lines = [
    "Plugin content review (local pattern scan; not a trust or malware verdict):",
  ];
  for (const plugin of report.plugins) {
    lines.push(`\n${plugin.id}: ${plugin.files.length} files, digest ${plugin.digest}`);
    const opaque = plugin.files.filter((file) => file.inspection !== "text");
    for (const file of opaque) {
      lines.push(`  ${file.path} (${file.bytes} bytes, mode ${file.mode.toString(8)}, ${file.inspection}; behavior not inspected)`);
    }
    for (const finding of plugin.findings) {
      lines.push(`  ${finding.path}:${finding.line} [${finding.rule}] ${finding.explanation}`);
    }
    for (const issue of plugin.issues) lines.push(`  ${issue.path}: ${issue.reason}`);
    if (plugin.findings.length === 0) lines.push("  No listed patterns found.");
  }
  if (!report.complete) lines.push("\nCoverage is incomplete; installation is blocked.");
  lines.push("Opaque files and Git metadata are hash-bound but are not inspected.");
  ctx.stderr.write(`${lines.join("\n")}\n`);
}

async function acknowledgePluginContentReview(
  ctx: RunContext,
  pluginId: string,
  report: NonNullable<OrvletPluginInstallData["contentReview"]>,
  dependencyIds: readonly string[] = [],
): Promise<boolean> {
  if (!report.complete) {
    ctx.stderr.write("Plugin content review is incomplete. Nothing was installed or updated.\n");
    return false;
  }
  if (!ctx.stdin.isTTY) {
    ctx.stderr.write("Review and acknowledge plugin content on an interactive terminal. Nothing was installed or updated.\n");
    return false;
  }
  const prompt = createInterface({ input: ctx.stdin, output: ctx.stderr, terminal: false });
  try {
    if (dependencyIds.length > 0) {
      const listed = dependencyIds.map((id) => `  ${id}`).join("\n");
      const depAnswer = (await prompt.question(`${pluginId} depends on ${dependencyIds.length} other plugin(s) that will also be installed:\n${listed}\nInstall these dependencies? [y/N] `)).trim().toLowerCase();
      if (depAnswer !== "y" && depAnswer !== "yes") return false;
    }
    const answer = (await prompt.question(`Install or update ${pluginId} using these reviewed bytes? [y/N] `)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } catch {
    return false;
  } finally {
    prompt.close();
  }
}

function reportReviewNotAccepted(
  ctx: RunContext,
  options: GlobalOptions,
  pluginId: string,
  contentReview: NonNullable<OrvletPluginInstallData["contentReview"]> | undefined,
  diagnostics: OrvletPluginInstallData["diagnostics"],
  reason: "not-approved" | "review-unavailable",
): number {
  if (options.json) {
    ctx.stdout.write(formatJson({
      pluginId,
      ok: false,
      contentReviewStatus: reason,
      ...(contentReview ? { contentReview } : {}),
      diagnostics: diagnostics.map(formatDiagnosticJson),
    }));
  } else if (reason === "not-approved") {
    ctx.stderr.write("Plugin content was not approved. Nothing was installed or updated.\n");
  }
  return 1;
}

/**
 * `orvlet plugins update --all`: updates every installed plugin whose marketplace is a GitHub repository (row 2391),
 * one at a time through the same content review as a single update. A failing plugin does not stop the others; the
 * exit code is 1 if any failed. Nothing is stopped or restarted: only the Host's update operation is called.
 */
export async function runPluginsUpdateAllCommand(
  ctx: RunContext,
  options: GlobalOptions,
  deps: PluginsCommandDependencies,
  flags: PluginsCommandFlags,
): Promise<number> {
  resolveScope(flags.scope);
  const overview = (await resolveDep(deps, "getPluginsOverview"))(baseOptions(deps));
  const githubMarketplaces = new Set(
    overview.marketplaces.filter((marketplace) => marketplace.source.source === "github").map((marketplace) => marketplace.id),
  );
  const targets = overview.installedPlugins
    .filter((plugin) => githubMarketplaces.has(plugin.marketplace))
    .map((plugin) => plugin.id)
    .sort();
  if (targets.length === 0) {
    ctx.stdout.write(options.json ? formatJson({ updated: [] }) : "No installed plugins come from GitHub.\n");
    return 0;
  }
  let exitCode = 0;
  for (const pluginId of targets) {
    const code = await runPluginsUpdateCommand(ctx, options, deps, flags, pluginId);
    if (code !== 0) exitCode = 1;
  }
  return exitCode;
}

export async function runPluginsUpdateCommand(
  ctx: RunContext,
  options: GlobalOptions,
  deps: PluginsCommandDependencies,
  flags: PluginsCommandFlags,
  identifier: string,
): Promise<number> {
  resolveScope(flags.scope);
  const pluginId = await resolveLoadedPluginId(deps, identifier);
  const updatePlugin = await resolveDep(deps, "updatePlugin");
  const request = { ...baseOptions(deps), pluginId };
  let result = await updatePlugin({ ...request, reviewContent: true });
  if (result.contentReview) {
    writePluginContentReview(ctx, result.contentReview);
    if (!(await acknowledgePluginContentReview(ctx, pluginId, result.contentReview))) {
      return reportReviewNotAccepted(ctx, options, pluginId, result.contentReview, result.diagnostics, "not-approved");
    }
    result = await updatePlugin({ ...request, contentReviewId: result.contentReview.reviewId });
  } else if (!hasErrors(result.diagnostics)) {
    ctx.stderr.write(`The Host did not return a content review for ${pluginId}. Nothing was updated.\n`);
    return reportReviewNotAccepted(ctx, options, pluginId, undefined, result.diagnostics, "review-unavailable");
  }
  const current = result.installedPlugins.find((plugin) => plugin.id === pluginId);
  const failed = hasErrors(result.diagnostics);
  if (options.json) {
    ctx.stdout.write(
      formatJson({
        pluginId,
        ok: !failed,
        previousVersion: result.previousVersion,
        ...(current?.version ? { version: current.version } : {}),
        installed: result.installedPlugins.map(formatInstalledPluginJson),
        diagnostics: result.diagnostics.map(formatDiagnosticJson),
      }),
    );
    return failed ? 1 : 0;
  }
  if (failed) {
    ctx.stderr.write(
      `Failed to update plugin ${pluginId}\n${formatDiagnosticLines(result.diagnostics)}`,
    );
    return 1;
  }
  const version = current?.version ?? "";
  ctx.stdout.write(
    version && version === result.previousVersion
      ? `Plugin ${pluginId} is already up to date (${version}).\n`
      : `Updated plugin ${pluginId} from ${result.previousVersion || "unknown"} to ${version || "unknown"}. Restart orvlet to apply.\n`,
  );
  writeWarnings(ctx, result.diagnostics);
  return 0;
}

function reportInstallOutcome(
  ctx: RunContext,
  options: GlobalOptions,
  result: OrvletPluginInstallData,
  pluginId: string,
): number {
  const failed = hasErrors(result.diagnostics);
  if (options.json) {
    ctx.stdout.write(
      formatJson({
        pluginId,
        ok: !failed,
        installed: result.installedPlugins.map(formatInstalledPluginJson),
        dependencyClosure: result.dependencyClosure,
        diagnostics: result.diagnostics.map(formatDiagnosticJson),
      }),
    );
    return failed ? 1 : 0;
  }
  if (failed) {
    ctx.stderr.write(
      `Failed to install plugin ${pluginId}\n${formatDiagnosticLines(result.diagnostics)}`,
    );
    return 1;
  }
  for (const plugin of result.installedPlugins) {
    const version = plugin.version ? ` (${plugin.version})` : "";
    ctx.stdout.write(
      `Installed plugin ${plugin.id}${version} [${plugin.enabled ? "enabled" : "disabled"}]\n`,
    );
  }
  writeWarnings(ctx, result.diagnostics);
  return 0;
}
