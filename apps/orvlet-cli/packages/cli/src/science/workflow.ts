// The workflow file, its evaluation cases and the lock of a reproducible scientific workflow
// (specs/science-workflows-row1488.md, "Workflow file" and "Lock"). Validation and evaluation are pure;
// hashing reads files asynchronously.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

export class ScienceError extends Error {}

/** A project-relative POSIX path, or null. */
export function normalizeSciencePath(path: string): string | null {
  const trimmed = path.trim();
  if (!trimmed || trimmed.length > 1024 || trimmed.startsWith("/") || trimmed.includes("\\") || trimmed.includes("\u0000") || /^[A-Za-z]:/u.test(trimmed)) {
    return null;
  }
  const segments = trimmed.split("/");
  return segments.some((segment) => segment === "" || segment === "." || segment === "..") ? null : segments.join("/");
}

const pathSchema = z.string().refine((value) => normalizeSciencePath(value) === value, "Use a project-relative path without ..");
const fieldCaseSchema = z.union([
  z.object({ equals: z.union([z.number(), z.string(), z.boolean()]), tolerance: z.number().nonnegative().optional() }).strict(),
  z.object({ includes: z.union([z.string(), z.number()]) }).strict(),
]);
const expectSchema = z
  .object({
    exitCode: z.number().int().optional(),
    noSorry: z.boolean().optional(),
    axiomFree: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_.']*$/u)).max(32).optional(),
    json: z.object({ file: pathSchema, fields: z.record(z.string().min(1).max(200), fieldCaseSchema) }).strict().optional(),
    includes: z.array(z.string().min(1).max(500)).max(64).optional(),
  })
  .strict();
export type ScienceExpect = z.infer<typeof expectSchema>;

const stepBase = { id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/u), expect: expectSchema.optional() };
const stepSchema = z.discriminatedUnion("tool", [
  z.object({ ...stepBase, tool: z.literal("lean"), file: pathSchema, inputs: z.array(pathSchema).max(64).optional() }).strict(),
  z
    .object({
      ...stepBase,
      tool: z.literal("python"),
      script: pathSchema,
      args: z.array(z.string().max(500)).max(32).optional(),
      inputs: z.array(pathSchema).max(64).optional(),
      outputs: z.array(pathSchema).min(1).max(64),
    })
    .strict(),
  z
    .object({
      ...stepBase,
      tool: z.literal("sequence"),
      operation: z.enum(["gc-content", "reverse-complement", "translate", "kmers"]),
      input: pathSchema,
      output: pathSchema,
      k: z.number().int().min(1).max(12).optional(),
    })
    .strict(),
  z.object({ ...stepBase, tool: z.literal("literature"), bib: pathSchema, query: z.string().trim().min(1).max(500), output: pathSchema, limit: z.number().int().min(1).max(100).optional() }).strict(),
]);
export type ScienceStep = z.infer<typeof stepSchema>;

export const scienceWorkflowSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    environment: z
      .object({
        lean: z.object({ toolchain: z.string().regex(/^[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+:[A-Za-z0-9_.+-]+$/u) }).strict().optional(),
        python: z.object({ packages: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/u)).max(64).optional() }).strict().optional(),
      })
      .strict()
      .optional(),
    steps: z.array(stepSchema).min(1).max(32),
  })
  .strict()
  .superRefine((workflow, context) => {
    const ids = new Set<string>();
    for (const step of workflow.steps) {
      if (ids.has(step.id)) context.addIssue({ code: "custom", message: `The step id ${step.id} is used twice.` });
      ids.add(step.id);
    }
    if (workflow.steps.some((step) => step.tool === "lean") && !workflow.environment?.lean) {
      context.addIssue({ code: "custom", message: "A Lean step needs environment.lean.toolchain." });
    }
  });
export type ScienceWorkflow = z.infer<typeof scienceWorkflowSchema>;

export interface ScienceLock {
  version: 1;
  workflow: string;
  workflowSha256: string;
  orvletVersion: string;
  inputs: Record<string, string>;
  environment: {
    lean?: { toolchain: string; version: string };
    python?: { version: string; packages: Record<string, string> };
  };
}

export function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export async function sha256File(path: string): Promise<string> {
  return sha256(await readFile(path));
}

export function parseScienceWorkflow(text: string): ScienceWorkflow {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new ScienceError("The workflow file is not valid JSON.");
  }
  const parsed = scienceWorkflowSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ScienceError(`The workflow file is not valid: ${issue ? `${issue.path.join(".") || "workflow"}: ${issue.message}` : "unknown problem"}.`);
  }
  return parsed.data;
}

/** Files a step reads from the project (its own file or script, inputs, FASTA, BibTeX). */
export function stepReads(step: ScienceStep): string[] {
  switch (step.tool) {
    case "lean":
      return [step.file, ...(step.inputs ?? [])];
    case "python":
      return [step.script, ...(step.inputs ?? [])];
    case "sequence":
      return [step.input];
    case "literature":
      return [step.bib];
  }
}

export function stepWrites(step: ScienceStep): string[] {
  switch (step.tool) {
    case "lean":
      return [];
    case "python":
      return step.outputs;
    case "sequence":
    case "literature":
      return [step.output];
  }
}

/** Project files the workflow reads that no earlier step writes: what the lock hashes and a run copies. */
export function workflowInputs(workflow: ScienceWorkflow): string[] {
  const produced = new Set<string>();
  const inputs = new Set<string>();
  for (const step of workflow.steps) {
    for (const path of stepReads(step)) if (!produced.has(path)) inputs.add(path);
    for (const path of stepWrites(step)) produced.add(path);
  }
  return [...inputs].sort();
}

export async function hashInputs(projectRoot: string, workflow: ScienceWorkflow): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const path of workflowInputs(workflow)) {
    try {
      out[path] = await sha256File(join(projectRoot, path));
    } catch {
      throw new ScienceError(`The input ${path} does not exist.`);
    }
  }
  return out;
}

/** Differences between a lock and the current state, in words; empty when nothing drifted. */
export function lockDrift(locked: ScienceLock, current: Omit<ScienceLock, "orvletVersion">): string[] {
  const drift: string[] = [];
  if (locked.workflowSha256 !== current.workflowSha256) drift.push("The workflow file changed since it was locked.");
  for (const [path, hash] of Object.entries(current.inputs)) {
    if (locked.inputs[path] === undefined) drift.push(`The input ${path} is not in the lock.`);
    else if (locked.inputs[path] !== hash) drift.push(`The input ${path} changed since it was locked.`);
  }
  const lockedLean = locked.environment.lean;
  const lean = current.environment.lean;
  if (lockedLean && lean && (lockedLean.toolchain !== lean.toolchain || lockedLean.version !== lean.version)) {
    drift.push(`Lean drifted: locked ${lockedLean.toolchain} (${lockedLean.version}), now ${lean.toolchain} (${lean.version}).`);
  }
  const lockedPython = locked.environment.python;
  const python = current.environment.python;
  if (lockedPython && python) {
    if (lockedPython.version !== python.version) drift.push(`Python drifted: locked ${lockedPython.version}, now ${python.version}.`);
    for (const [name, version] of Object.entries(python.packages)) {
      const was = lockedPython.packages[name];
      if (was !== version) drift.push(`The Python package ${name} drifted: locked ${was ?? "not installed"}, now ${version}.`);
    }
  }
  return drift;
}

// ── Evaluation cases ──

export interface CaseResult {
  case: string;
  passed: boolean;
  detail: string;
}

function fieldAt(value: unknown, path: string): unknown {
  let current = value;
  for (const part of path.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = Array.isArray(current) ? current[Number(part)] : (current as Record<string, unknown>)[part];
  }
  return current;
}

/** Scores a step's evaluation cases. Pure: the caller passes what the step produced. */
export function evaluateCases(
  expect: ScienceExpect | undefined,
  produced: { exitCode: number; stdout: string; mainOutput: string | null; jsonFile: string | null; axioms?: Record<string, string[]> },
): CaseResult[] {
  const results: CaseResult[] = [];
  const wantExit = expect?.exitCode ?? 0;
  results.push({ case: "exitCode", passed: produced.exitCode === wantExit, detail: `exit code ${produced.exitCode}, expected ${wantExit}` });
  if (!expect) return results;
  if (expect.noSorry) {
    const sorry = /declaration uses [`']sorry[`']/u.test(produced.stdout);
    results.push({ case: "noSorry", passed: !sorry, detail: sorry ? "a declaration uses sorry" : "no declaration uses sorry" });
  }
  for (const name of expect.axiomFree ?? []) {
    const axioms = produced.axioms?.[name];
    const allowed = new Set(["propext", "Classical.choice", "Quot.sound"]);
    const extra = axioms?.filter((axiom) => !allowed.has(axiom)) ?? null;
    results.push({
      case: `axiomFree:${name}`,
      passed: extra !== null && extra.length === 0,
      detail: extra === null ? `${name} was not found` : extra.length === 0 ? `${name} uses only standard axioms` : `${name} depends on ${extra.join(", ")}`,
    });
  }
  if (expect.json) {
    let parsed: unknown = undefined;
    try {
      parsed = produced.jsonFile === null ? undefined : JSON.parse(produced.jsonFile);
    } catch {
      parsed = undefined;
    }
    for (const [path, rule] of Object.entries(expect.json.fields)) {
      const actual = parsed === undefined ? undefined : fieldAt(parsed, path);
      let passed = false;
      if ("equals" in rule) {
        passed =
          typeof rule.equals === "number" && typeof actual === "number"
            ? Math.abs(actual - rule.equals) <= (rule.tolerance ?? 0)
            : actual === rule.equals;
      } else {
        passed = Array.isArray(actual) ? actual.includes(rule.includes) : typeof actual === "string" && actual.includes(String(rule.includes));
      }
      results.push({ case: `json:${path}`, passed, detail: `${path} is ${JSON.stringify(actual) ?? "missing"}` });
    }
  }
  for (const text of expect.includes ?? []) {
    const haystack = produced.mainOutput ?? produced.stdout;
    results.push({ case: `includes:${text}`, passed: haystack.includes(text), detail: haystack.includes(text) ? `contains ${text}` : `does not contain ${text}` });
  }
  return results;
}

/** Parses `#print axioms` output: `'name' depends on axioms: [a, b]` or `'name' does not depend on any axioms`. */
export function parsePrintAxioms(output: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const match of output.matchAll(/'([^']+)' depends on axioms: \[([^\]]*)\]/gu)) {
    out[match[1]!] = match[2]!.split(",").map((axiom) => axiom.trim()).filter(Boolean);
  }
  for (const match of output.matchAll(/'([^']+)' does not depend on any axioms/gu)) out[match[1]!] = [];
  return out;
}
