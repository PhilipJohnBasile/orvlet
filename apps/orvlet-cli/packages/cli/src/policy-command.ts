// `orvlet policy show|check|templates` (specs/managed-policy.md, "Tooling"): reads the administrator's
// policy files or device-level configuration profile and says what they will do. Local files only;
// no runtime, provider, storage or network.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { MANAGED_POLICY_PREFERENCE_DOMAIN } from "@orvlet/shared/managed-policy";
import {
  inspectManagedPolicy,
  profileTemplateFor,
  readLoadedManagedPolicy,
  reportManagedSources,
  type ManagedPolicyReport,
} from "@orvlet/shared/managed-policy-report-node";
import type { ManagedPolicySources } from "@orvlet/shared/managed-policy-node";
import { WINDOWS_POLICY_KEY, WINDOWS_POLICY_VALUE, buildWindowsPolicyTemplates } from "@orvlet/shared/managed-policy-windows";
import { MANAGED_REQUIREMENTS_FILE_NAME } from "@orvlet/shared/managed-requirements";
import {
  listManageablePolicySettings,
  type ManageablePolicyScope,
} from "@orvlet/shared/managed-policy-settings-catalog";

const USAGE = `Usage:
  orvlet policy show [--json]
  orvlet policy check <file> [--json]
  orvlet policy settings [--scope all|settings|requirements] [--json]
  orvlet policy templates <directory> [--settings <managed-settings.json>] [--requirements <managed-requirements.json>]

show prints the installed managed policy: its source, SHA-256 fingerprint, the settings it locks or
defaults, the rejected keys, what the requirements do, and whether the Local Host has loaded it.
check validates one managed-settings.json or managed-requirements.json offline and prints what it will do.
settings lists every managed-policy-manageable setting and requirement key, type, default, and description.
templates writes macos/orvlet.mobileconfig, a device profile for the preference domain ${MANAGED_POLICY_PREFERENCE_DOMAIN}
that carries the same keys as your files. None of them makes a network call.
`;

export interface PolicyCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  /** Test seam: the home whose Local Host marker is read. */
  home?: string;
}

function describeSource(sources: ManagedPolicySources): string[] {
  switch (sources.kind) {
    case "none":
      return ["Source: none (no managed policy is installed)"];
    case "files":
      return [
        "Source: policy files",
        ...(sources.settings ? [`  settings: ${sources.settings.path}`] : []),
        ...(sources.requirements ? [`  requirements: ${sources.requirements.path}`] : []),
      ];
    case "profile":
      return [`Source: configuration profile ${sources.profilePath}`];
    default:
      return [`Source: refused (${sources.profilePath ?? "policy"})`];
  }
}

export function describeReport(report: ManagedPolicyReport): string {
  const lines = describeSource(report.sources);
  lines.push(`Fingerprint (SHA-256): ${report.sources.fingerprint}`);
  if (report.settings) {
    lines.push(`Settings locked by the administrator: ${report.settings.lockedKeys.length ? report.settings.lockedKeys.join(", ") : "none"}`);
    lines.push(`Settings defaulted (the user may change): ${report.settings.defaultKeys.length ? report.settings.defaultKeys.join(", ") : "none"}`);
    if (report.settings.rejectedKeys.length) lines.push(`Rejected keys: ${report.settings.rejectedKeys.join(", ")}`);
  }
  if (report.requirements) {
    lines.push("Requirements:");
    for (const effect of report.requirements.effects) lines.push(`  ${effect}`);
  }
  if (report.problems.length) {
    lines.push("Problems (Orvlet will not start until fixed):");
    for (const problem of report.problems) lines.push(`  ${problem}`);
  }
  return `${lines.join("\n")}\n`;
}

function reportForFile(path: string, text: string): ManagedPolicyReport {
  const name = basename(path);
  let looksLikeRequirements = name === MANAGED_REQUIREMENTS_FILE_NAME || name.includes("requirements");
  if (!looksLikeRequirements) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      looksLikeRequirements = parsed !== null && typeof parsed === "object" && "version" in parsed;
    } catch {
      // reported below as invalid JSON
    }
  }
  const document = { path, text };
  return reportManagedSources({
    kind: "files",
    ...(looksLikeRequirements ? { requirements: document } : { settings: document }),
    fingerprint: "",
  });
}

export async function runPolicyCommand(context: PolicyCommandContext): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...context.argv],
      allowPositionals: true,
      options: {
        json: { type: "boolean" },
        scope: { type: "string" },
        settings: { type: "string" },
        requirements: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 1;
  }
  const { values, positionals } = parsed;
  const [action, target] = positionals as string[];
  if (values.help || !action) {
    (values.help ? context.stdout : context.stderr).write(USAGE);
    return values.help ? 0 : 1;
  }

  if (action === "show") {
    const report = await inspectManagedPolicy({ env: context.env });
    const loaded = await readLoadedManagedPolicy(context.home ?? context.env.HOME?.trim() ?? homedir());
    const hostState =
      report.sources.kind === "none" && !loaded
        ? "No policy installed; the Local Host has not recorded loading one."
        : !loaded
          ? "The Local Host has not recorded loading a policy. Start or restart Orvlet to apply the installed policy."
          : loaded.fingerprint === report.sources.fingerprint
            ? `The running Local Host loaded this policy (${loaded.loadedAt}).`
            : "Restart Orvlet to apply the installed policy: the Local Host loaded an older one.";
    if (values.json) {
      context.stdout.write(`${JSON.stringify({ ...report, host: { loaded: loaded?.fingerprint === report.sources.fingerprint, detail: hostState } }, null, 2)}\n`);
    } else {
      context.stdout.write(`${describeReport(report)}${hostState}\n`);
    }
    return report.problems.length ? 1 : 0;
  }

  if (action === "check") {
    if (!target) {
      context.stderr.write(`check needs a file.\n${USAGE}`);
      return 1;
    }
    let text: string;
    try {
      text = await readFile(target, "utf8");
    } catch {
      context.stderr.write(`${target}: could not be read.\n`);
      return 1;
    }
    const report = reportForFile(target, text);
    context.stdout.write(values.json ? `${JSON.stringify(report, null, 2)}\n` : describeReport(report));
    return report.problems.length ? 1 : 0;
  }

  if (action === "settings") {
    const rawScope = typeof values.scope === "string" ? values.scope.trim() : "all";
    if (rawScope !== "all" && rawScope !== "settings" && rawScope !== "requirements") {
      context.stderr.write(`--scope must be all, settings, or requirements.\n${USAGE}`);
      return 1;
    }
    const entries = listManageablePolicySettings({
      scope: rawScope as "all" | ManageablePolicyScope,
    });
    if (values.json) {
      context.stdout.write(`${JSON.stringify({ scope: rawScope, count: entries.length, settings: entries }, null, 2)}\n`);
      return 0;
    }
    const lines = entries.map((entry) => {
      const defText = entry.defaultValue === null ? "unset" : JSON.stringify(entry.defaultValue);
      return `[${entry.scope}] ${entry.key} (${entry.type}, default: ${defText})\n  ${entry.description}`;
    });
    context.stdout.write(`${lines.join("\n")}\n`);
    return 0;
  }

  if (action === "templates") {
    if (!target) {
      context.stderr.write(`templates needs a directory.\n${USAGE}`);
      return 1;
    }
    const documents: { settings?: Record<string, unknown>; requirements?: Record<string, unknown> } = {};
    for (const [flag, key] of [["settings", "settings"], ["requirements", "requirements"]] as const) {
      const path = values[flag];
      if (typeof path !== "string") continue;
      const report = reportForFile(path, await readFile(path, "utf8").catch(() => ""));
      if (report.problems.length) {
        context.stderr.write(`Not writing a template: ${report.problems.join(" ")}\n`);
        return 1;
      }
      documents[key] = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    }
    const template = profileTemplateFor(documents.settings, documents.requirements);
    if (!template.ok) {
      context.stderr.write(`${template.error}\n`);
      return 1;
    }
    const directory = join(target, "macos");
    await mkdir(directory, { recursive: true });
    const file = join(directory, "orvlet.mobileconfig");
    await writeFile(file, template.xml, { mode: 0o644 });
    const windows = buildWindowsPolicyTemplates();
    await mkdir(join(target, "windows", "en-US"), { recursive: true });
    const admxFile = join(target, "windows", "orvlet.admx");
    const admlFile = join(target, "windows", "en-US", "orvlet.adml");
    await writeFile(admxFile, windows.admx, { mode: 0o644 });
    await writeFile(admlFile, windows.adml, { mode: 0o644 });
    context.stdout.write(`Wrote ${admxFile} and ${admlFile}\nCopy them to C:\\Windows\\PolicyDefinitions (and en-US) to manage the ${WINDOWS_POLICY_VALUE} REG_SZ value under ${WINDOWS_POLICY_KEY}.\n`);
    context.stdout.write(`Wrote ${file}\nInstall it as a device profile; Orvlet ignores user profiles and refuses to start if a profile and a policy file are both installed.\n`);
    return 0;
  }

  context.stderr.write(`Unknown policy command: ${action}\n${USAGE}`);
  return 1;
}
