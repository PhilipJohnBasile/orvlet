// `orvlet research reconcile <reconcile.json>` (specs/qualitative-research-coding.md,
// "Reconciliation"): reviews proposed deduplication groups and dataset joins over CSV, TSV, JSON
// or JSON-lines files. Everything written is a proposal for a person to review: no input row is
// deleted, merged or written back. Exit 0 = every dataset decoded, 1 = a dataset had decode
// errors (the review is still written), 2 = a refusal (nothing is written).
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, extname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { canonicalJson } from "@orvlet/shared/research-coding";
import {
  RESEARCH_RECONCILE_MAX_BYTES,
  RESEARCH_RECONCILE_MAX_ROWS,
  RESEARCH_RECONCILE_REVIEW_FORMAT,
  analyzeReconcile,
  decodeDelimited,
  researchReconcileSchema,
  type DecodedDataset,
  type ReconcileFormat,
} from "@orvlet/shared/research-reconcile";
import type { RunContext } from "@orvlet/shared-types";
import type { RunDependencies } from "../cli-types.js";
import { resolveCliCwd } from "../cwd.js";
import { resolveUserPath, sha256Text } from "../eval-experiment-report.js";

const EXIT_DECODED = 0;
const EXIT_DECODE_ERRORS = 1;
const EXIT_REFUSAL = 2;

export const RESEARCH_RECONCILE_USAGE = `Usage: orvlet research reconcile <reconcile.json> [--out <review.json>] [--cwd <dir>]

Reviews proposed deduplication and joins without changing any input file
(specs/qualitative-research-coding.md). --out writes the review (default <name>-reconcile.json).
Exit code: 0 when every dataset decoded, 1 when a dataset had decode errors, 2 for a refusal.`;

class ReconcileRefusal extends Error {}

export interface ResearchReconcileCommandInput {
  positionals: readonly string[];
  out?: string;
  cwd?: string;
  help?: boolean;
}

interface LoadedDataset {
  id: string;
  file: string;
  bytes: number;
  sha256Before: string;
  columns: string[];
  rows: Record<string, string>[];
  errors: { row: number; message: string }[];
}

function formatOf(path: string): ReconcileFormat {
  const extension = extname(path).toLowerCase();
  if (extension === ".csv") return "csv";
  if (extension === ".tsv") return "tsv";
  if (extension === ".json") return "json";
  if (extension === ".jsonl" || extension === ".ndjson") return "jsonl";
  throw new ReconcileRefusal(
    `Dataset file ${path} has an unknown extension (use .csv, .tsv, .json or .jsonl).`,
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function loadDataset(input: {
  id: string;
  file: string;
  baseDir: string;
}): Promise<LoadedDataset> {
  const path = resolveUserPath(input.file, input.baseDir);
  let size: number;
  try {
    size = (await stat(path)).size;
  } catch (error) {
    return {
      id: input.id,
      file: path,
      bytes: 0,
      sha256Before: "",
      columns: [],
      rows: [],
      errors: [{ row: 0, message: `the file could not be read: ${errorMessage(error)}` }],
    };
  }
  if (size > RESEARCH_RECONCILE_MAX_BYTES) {
    return {
      id: input.id,
      file: path,
      bytes: size,
      sha256Before: "",
      columns: [],
      rows: [],
      errors: [
        {
          row: 0,
          message: `the file is ${size} bytes, more than the ${RESEARCH_RECONCILE_MAX_BYTES} byte limit`,
        },
      ],
    };
  }
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    return {
      id: input.id,
      file: path,
      bytes: size,
      sha256Before: "",
      columns: [],
      rows: [],
      errors: [{ row: 0, message: `the file could not be read: ${errorMessage(error)}` }],
    };
  }
  const decoded: DecodedDataset = decodeDelimited({
    text,
    format: formatOf(path),
    maxRows: RESEARCH_RECONCILE_MAX_ROWS,
  });
  return {
    id: input.id,
    file: path,
    bytes: size,
    sha256Before: sha256Text(text),
    columns: decoded.columns,
    rows: decoded.rows,
    errors: decoded.errors,
  };
}

export async function runResearchReconcileCommand(
  ctx: RunContext,
  input: ResearchReconcileCommandInput,
  deps: RunDependencies,
  version: string,
): Promise<number> {
  try {
    if (input.help === true) {
      ctx.stdout.write(`${RESEARCH_RECONCILE_USAGE}\n`);
      return EXIT_DECODED;
    }
    if (input.positionals.length !== 1) {
      throw new ReconcileRefusal("research reconcile takes exactly one reconcile file.");
    }
    const workingDirectory = resolveCliCwd({ cwd: deps.cwd ?? process.cwd, requestedCwd: input.cwd });
    const reconcilePath = resolve(workingDirectory, input.positionals[0]!);
    const reconcileDir = dirname(reconcilePath);
    let reconcileJson: unknown;
    try {
      reconcileJson = JSON.parse(await readFile(reconcilePath, "utf8"));
    } catch (error) {
      throw new ReconcileRefusal(`The reconcile file ${reconcilePath} could not be read: ${errorMessage(error)}`);
    }
    const parsed = researchReconcileSchema.safeParse(reconcileJson);
    if (!parsed.success) {
      throw new ReconcileRefusal(
        `The reconcile file is invalid:\n${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("\n")}`,
      );
    }
    const reconcile = parsed.data;

    const loaded = await Promise.all(
      reconcile.datasets.map((dataset) =>
        loadDataset({ id: dataset.id, file: dataset.file, baseDir: reconcileDir }),
      ),
    );
    const byId = new Map(loaded.map((dataset) => [dataset.id, dataset]));

    // Rules may only name datasets the file lists; keys and columns must exist in them.
    for (const rule of reconcile.dedupe) {
      const dataset = byId.get(rule.dataset);
      if (!dataset) throw new ReconcileRefusal(`Dedupe rule names unknown dataset ${JSON.stringify(rule.dataset)}.`);
      for (const key of rule.keys) {
        if (!dataset.columns.includes(key)) {
          throw new ReconcileRefusal(
            `Dedupe rule on dataset ${JSON.stringify(rule.dataset)} names unknown column ${JSON.stringify(key)}.`,
          );
        }
      }
      if (rule.near && !dataset.columns.includes(rule.near.column)) {
        throw new ReconcileRefusal(
          `Dedupe rule on dataset ${JSON.stringify(rule.dataset)} names unknown column ${JSON.stringify(rule.near.column)}.`,
        );
      }
    }
    for (const rule of reconcile.joins) {
      const left = byId.get(rule.left.dataset);
      const right = byId.get(rule.right.dataset);
      if (!left) throw new ReconcileRefusal(`Join ${JSON.stringify(rule.id)} names unknown dataset ${JSON.stringify(rule.left.dataset)}.`);
      if (!right) throw new ReconcileRefusal(`Join ${JSON.stringify(rule.id)} names unknown dataset ${JSON.stringify(rule.right.dataset)}.`);
      if (!left.columns.includes(rule.left.column)) {
        throw new ReconcileRefusal(
          `Join ${JSON.stringify(rule.id)} names unknown column ${JSON.stringify(rule.left.column)} in dataset ${JSON.stringify(rule.left.dataset)}.`,
        );
      }
      if (!right.columns.includes(rule.right.column)) {
        throw new ReconcileRefusal(
          `Join ${JSON.stringify(rule.id)} names unknown column ${JSON.stringify(rule.right.column)} in dataset ${JSON.stringify(rule.right.dataset)}.`,
        );
      }
    }

    const analysis = analyzeReconcile({
      datasets: loaded.map((dataset) => ({ id: dataset.id, columns: dataset.columns, rows: dataset.rows })),
      input: { dedupe: reconcile.dedupe, joins: reconcile.joins },
    });

    // Originals are only read, never written: hash each input again and prove it did not change.
    const after: { id: string; sha256After: string }[] = await Promise.all(
      loaded.map(async (dataset) => {
        if (dataset.sha256Before === "") return { id: dataset.id, sha256After: "" };
        try {
          return { id: dataset.id, sha256After: sha256Text(await readFile(dataset.file, "utf8")) };
        } catch {
          return { id: dataset.id, sha256After: "" };
        }
      }),
    );
    const afterById = new Map(after.map((entry) => [entry.id, entry.sha256After]));
    const originals = loaded.map((dataset) => ({
      id: dataset.id,
      sha256Before: dataset.sha256Before,
      sha256After: afterById.get(dataset.id) ?? "",
    }));
    const originalsUnchanged = originals.every(
      (entry) => entry.sha256Before !== "" && entry.sha256Before === entry.sha256After,
    );

    const body = {
      format: RESEARCH_RECONCILE_REVIEW_FORMAT,
      name: reconcile.name,
      datasets: loaded.map((dataset) => ({
        id: dataset.id,
        file: dataset.file,
        sha256: dataset.sha256Before === "" ? null : dataset.sha256Before,
        bytes: dataset.bytes,
        columns: dataset.columns,
        rows: dataset.rows.length,
        errors: dataset.errors,
      })),
      dedupe: analysis.dedupe,
      joins: analysis.joins,
      originals,
      originalsUnchanged,
    };
    const review = {
      ...body,
      cliVersion: version,
      createdAt: new Date().toISOString(),
      reviewSha256: sha256Text(canonicalJson(body)),
    };
    const outPath = resolve(workingDirectory, input.out ?? `${reconcile.name}-reconcile.json`);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, `${JSON.stringify(review, null, 2)}\n`);

    const decodeErrors = loaded.reduce((total, dataset) => total + dataset.errors.length, 0);
    const groups = analysis.dedupe.reduce((total, rule) => total + rule.groups.length, 0);
    const pairs = analysis.joins.reduce((total, join) => total + join.matched.length, 0);
    ctx.stdout.write(
      `${reconcile.name}: ${loaded.length} dataset(s), ${groups} proposed duplicate group(s), ${pairs} join pair(s), ${decodeErrors} decode error(s)\n`,
    );
    ctx.stdout.write(`Review: ${outPath} (sha256 ${review.reviewSha256})\n`);
    return decodeErrors > 0 ? EXIT_DECODE_ERRORS : EXIT_DECODED;
  } catch (error) {
    ctx.stderr.write(`Error: ${error instanceof ReconcileRefusal ? error.message : errorMessage(error)}\n`);
    return EXIT_REFUSAL;
  }
}

/** Parses `orvlet research reconcile` flags; shared with the research dispatcher. */
export function parseResearchReconcileArgs(argv: readonly string[]): ResearchReconcileCommandInput {
  const { values, positionals } = parseArgs({
    args: [...argv],
    options: {
      out: { type: "string" },
      cwd: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
    strict: true,
  });
  return {
    positionals,
    ...(values.out !== undefined ? { out: values.out } : {}),
    ...(values.cwd !== undefined ? { cwd: values.cwd } : {}),
    ...(values.help === true ? { help: true as const } : {}),
  };
}
