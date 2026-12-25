// `orvlet security exposure` (specs/harness-exposure-scan.md): a local, read-only scan of Orvlet's
// own harness configuration. Findings never include configuration values.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { scanHarnessExposure, type ExposureFinding, type ExposureInput } from "@orvlet/core";
import type { RunContext } from "@orvlet/shared-types";

const LEVEL = { none: -1, high: 0, medium: 1, low: 2 } as const;

export function exposureSources(home: string, project: string): ExposureInput[] {
  const at = (scope: "user" | "project", kind: ExposureInput["kind"], file: string): ExposureInput => ({ file, scope, kind, text: "" });
  return [
    at("user", "config", join(home, ".orvlet", "cli", "config.json")),
    at("user", "mcp", join(home, ".agents", "mcp.json")),
    at("user", "sandbox", join(home, ".orvlet", "cli", "command-sandbox.json")),
    at("project", "config", join(project, "orvlet.json")),
    at("project", "config", join(project, ".orvlet", "config.json")),
    at("project", "mcp", join(project, ".agents", "mcp.json")),
  ];
}

export async function collectExposureInputs(home: string, project: string): Promise<ExposureInput[]> {
  const inputs: ExposureInput[] = [];
  for (const source of exposureSources(home, project)) {
    try {
      inputs.push({ ...source, text: await readFile(source.file, "utf8") });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return inputs;
}

export function formatExposureText(findings: readonly ExposureFinding[]): string {
  if (findings.length === 0) return "No harness configuration exposures found. This is a heuristic check, not proof of safety.\n";
  const lines = findings.map((f) => `${f.file} ${f.jsonPath} [${f.severity}] ${f.rule} — ${f.message}`);
  return `${lines.join("\n")}\n${findings.length} finding(s). Secret values are never printed.\n`;
}

export async function runSecurityExposureCommand(ctx: RunContext, argv: readonly string[], cwd: string): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      home: { type: "string" },
      project: { type: "string" },
      format: { type: "string", default: "text" },
      "fail-on": { type: "string", default: "none" },
    },
    strict: true,
  });
  const failOn = values["fail-on"] as string;
  if (!(failOn in LEVEL)) throw new Error("--fail-on must be high, medium, low or none.");
  if (values.format !== "text" && values.format !== "json") throw new Error("--format must be text or json.");
  const inputs = await collectExposureInputs(resolve(values.home ?? homedir()), resolve(cwd, values.project ?? "."));
  const findings = scanHarnessExposure(inputs);
  ctx.stdout.write(values.format === "json" ? `${JSON.stringify({ findings }, null, 2)}\n` : formatExposureText(findings));
  const limit = LEVEL[failOn as keyof typeof LEVEL];
  return findings.some((f) => LEVEL[f.severity] <= limit) ? 1 : 0;
}

