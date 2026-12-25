import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { atomicWritePrivateTextFile } from "./node/privateFilePersistence.js";
import { analyzeManagedSettings, buildManagedProfileTemplate, describeManagedRequirements } from "./managed-policy.js";
import { readManagedPolicySources, type ManagedPolicyReadOptions, type ManagedPolicySources } from "./managed-policy-node.js";
import { parseManagedRequirementsText } from "./managed-requirements.js";

/**
 * What the installed policy is and does (`orvlet policy show|check`, and the Host's startup check).
 * Local files only; no network call.
 */

export interface ManagedPolicyReport {
  sources: ManagedPolicySources;
  /** Locked and default keys of the settings document. */
  settings?: { path: string; lockedKeys: string[]; defaultKeys: string[]; rejectedKeys: string[] };
  requirements?: { path: string; effects: string[] };
  /** Everything that makes the policy unusable, each naming its file. Empty means Orvlet may start. */
  problems: string[];
}

function settingsReport(text: string, path: string): { report?: ManagedPolicyReport["settings"]; problem?: string } {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return { problem: `${path}: not valid JSON.` };
  }
  const analysis = analyzeManagedSettings(doc);
  if (!analysis.usable) return { problem: `${path}: must be a JSON object.` };
  const report = { path, lockedKeys: Object.keys(analysis.locked), defaultKeys: Object.keys(analysis.defaults), rejectedKeys: analysis.rejectedKeys };
  if (analysis.voidsFile) {
    return { report, problem: `${path}: invalid value for ${analysis.rejectedKeys.join(", ")}; the file would be ignored.` };
  }
  return { report };
}

export function reportManagedSources(sources: ManagedPolicySources): ManagedPolicyReport {
  const problems: string[] = [];
  if (sources.kind === "refused") problems.push(`${sources.profilePath ?? "policy"}: ${sources.refusal ?? "refused."}`);
  const report: ManagedPolicyReport = { sources, problems };
  if (sources.kind === "refused") return report;
  if (sources.settings) {
    if (sources.settings.text === undefined) problems.push(`${sources.settings.path}: ${sources.settings.error ?? "could not be read."}`);
    else {
      const analyzed = settingsReport(sources.settings.text, sources.settings.path);
      report.settings = analyzed.report;
      if (analyzed.problem) problems.push(analyzed.problem);
    }
  }
  if (sources.requirements) {
    if (sources.requirements.text === undefined) problems.push(`${sources.requirements.path}: ${sources.requirements.error ?? "could not be read."}`);
    else {
      const parsed = parseManagedRequirementsText(sources.requirements.text);
      if (parsed.ok) report.requirements = { path: sources.requirements.path, effects: describeManagedRequirements(parsed.requirements) };
      else problems.push(`${sources.requirements.path}: ${parsed.error}`);
    }
  }
  return report;
}

export async function inspectManagedPolicy(options: ManagedPolicyReadOptions = {}): Promise<ManagedPolicyReport> {
  return reportManagedSources(await readManagedPolicySources(options));
}

/** The sentence the desktop shows when it refuses to start, or undefined when the policy is usable. */
export function managedPolicyStartupRefusal(report: ManagedPolicyReport): string | undefined {
  return report.problems.length > 0
    ? `Orvlet cannot start because the managed policy cannot be enforced. ${report.problems.join(" ")} Ask your administrator to fix or remove it.`
    : undefined;
}

// ---- which policy the running Local Host loaded ----------------------------------------------

export function loadedManagedPolicyPath(home: string = homedir()): string {
  return join(home, ".orvlet", "cli", "managed-policy-loaded.json");
}

/** The Host records the fingerprint of the policy it enforces, so `orvlet policy show` can compare. */
export async function recordLoadedManagedPolicy(fingerprint: string, home: string = homedir(), now: Date = new Date()): Promise<void> {
  const file = loadedManagedPolicyPath(home);
  await mkdir(dirname(file), { recursive: true });
  await atomicWritePrivateTextFile(file, `${JSON.stringify({ fingerprint, loadedAt: now.toISOString(), pid: process.pid })}\n`);
}

export async function readLoadedManagedPolicy(home: string = homedir()): Promise<{ fingerprint: string; loadedAt: string; pid: number } | undefined> {
  try {
    const parsed = JSON.parse(await readFile(loadedManagedPolicyPath(home), "utf8")) as Record<string, unknown>;
    if (typeof parsed.fingerprint !== "string" || typeof parsed.loadedAt !== "string") return undefined;
    return { fingerprint: parsed.fingerprint, loadedAt: parsed.loadedAt, pid: typeof parsed.pid === "number" ? parsed.pid : 0 };
  } catch {
    return undefined;
  }
}

/** A stable UUID-shaped id derived from content, so the same policy yields the same profile. */
export function stableProfileUuid(seed: string): string {
  const hex = createHash("sha256").update(seed).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`.toUpperCase();
}

export function profileTemplateFor(settings?: Record<string, unknown>, requirements?: Record<string, unknown>) {
  const seed = JSON.stringify([settings ?? null, requirements ?? null]);
  return buildManagedProfileTemplate({
    settings,
    requirements,
    uuids: { profile: stableProfileUuid(`profile:${seed}`), payload: stableProfileUuid(`payload:${seed}`) },
  });
}

