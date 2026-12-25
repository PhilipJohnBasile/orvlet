// `orvlet canon publish|verify|score|retention` (specs/quality-canons.md, row 1699).
// Local files only; no model, network or runtime.
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import {
  compareCanonRetention,
  createQualityCanon,
  scoreTaskAgainstCanon,
  verifyQualityCanon,
  type QualityCanon,
  type QualityCriterion,
  type QualityTaskEvaluationInput,
} from "@orvlet/shared";

export const CANON_USAGE = `Usage:
  orvlet canon publish <spec.json> <out-canon.json> --owner [--json]
  orvlet canon verify <canon.json> [--json]
  orvlet canon score <canon.json> <evaluation.json> [--json]
  orvlet canon retention <canon.json> <baseline.json> <candidate.json> [--min-ratio <n>] [--json]

Versioned quality canons (slug@semver) with weighted, required and evidence-gated criteria.
Exit 0: valid / passed / held up; 2: score failed or retention regressed; 1: invalid or refused.
`;

async function readJsonFile<T>(filePath: string): Promise<T> {
  const raw = await readFile(filePath, "utf8");
  return JSON.parse(raw) as T;
}

export async function runCanonCommand(context: {
  argv: readonly string[];
  cwd: string;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}): Promise<number> {
  const [sub, ...rest] = context.argv;
  if (!sub || sub === "--help" || sub === "-h") {
    context.stdout.write(CANON_USAGE);
    return sub ? 0 : 1;
  }
  const json = rest.includes("--json");
  const ownerFlag = rest.includes("--owner");
  let minRatio = 0.95;
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg === "--json" || arg === "--owner") continue;
    if (arg === "--min-ratio") {
      minRatio = Number(rest[i + 1]);
      i += 1;
      continue;
    }
    if (arg.startsWith("--min-ratio=")) {
      minRatio = Number(arg.slice("--min-ratio=".length));
      continue;
    }
    positional.push(arg);
  }

  try {
    if (sub === "publish") {
      if (!ownerFlag) {
        context.stderr.write("Publishing a quality canon requires --owner.\n");
        return 1;
      }
      if (positional.length !== 2) {
        context.stderr.write(CANON_USAGE);
        return 1;
      }
      const specPath = resolve(context.cwd, positional[0]!);
      const outPath = resolve(context.cwd, positional[1]!);
      try {
        await stat(outPath);
        context.stderr.write(`Refusing to overwrite existing canon file ${JSON.stringify(outPath)}.\n`);
        return 1;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      const spec = await readJsonFile<{
        slug: string;
        version: string;
        title: string;
        principles?: string[];
        failurePatterns?: string[];
        passThreshold?: number;
        publishedAt?: string;
        criteria: QualityCriterion[];
      }>(specPath);
      const canon = createQualityCanon({
        ...spec,
        publishedBy: "owner",
      });
      await mkdir(dirname(outPath), { recursive: true });
      await writeFile(outPath, `${JSON.stringify(canon, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
      if (json) {
        context.stdout.write(`${JSON.stringify({ ok: true, id: canon.id, sha256: canon.sha256, path: outPath })}\n`);
      } else {
        context.stdout.write(`Published ${canon.id} (${canon.sha256.slice(0, 12)}) to ${outPath}\n`);
      }
      return 0;
    }

    if (sub === "verify") {
      if (positional.length !== 1) {
        context.stderr.write(CANON_USAGE);
        return 1;
      }
      const canonPath = resolve(context.cwd, positional[0]!);
      const raw = await readJsonFile<unknown>(canonPath);
      const verified = verifyQualityCanon(raw);
      if (!verified.ok) {
        context.stderr.write(`Invalid canon: ${verified.error}\n`);
        return 1;
      }
      if (json) {
        context.stdout.write(`${JSON.stringify({ ok: true, id: verified.canon.id, sha256: verified.canon.sha256 })}\n`);
      } else {
        context.stdout.write(`Verified ${verified.canon.id} (${verified.canon.sha256})\n`);
      }
      return 0;
    }

    if (sub === "score") {
      if (positional.length !== 2) {
        context.stderr.write(CANON_USAGE);
        return 1;
      }
      const canon = await readJsonFile<QualityCanon>(resolve(context.cwd, positional[0]!));
      const evaluation = await readJsonFile<QualityTaskEvaluationInput>(resolve(context.cwd, positional[1]!));
      const report = scoreTaskAgainstCanon(canon, evaluation);
      if (json) {
        context.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        context.stdout.write(
          `${report.canonId} task=${report.taskId} model=${report.modelId} score=${report.weightedScore} passed=${report.passed}\n`,
        );
      }
      return report.passed ? 0 : 2;
    }

    if (sub === "retention") {
      if (positional.length !== 3 || !Number.isFinite(minRatio) || minRatio <= 0 || minRatio > 1) {
        context.stderr.write(CANON_USAGE);
        return 1;
      }
      const canon = await readJsonFile<QualityCanon>(resolve(context.cwd, positional[0]!));
      const baseline = await readJsonFile<QualityTaskEvaluationInput[]>(resolve(context.cwd, positional[1]!));
      const candidate = await readJsonFile<QualityTaskEvaluationInput[]>(resolve(context.cwd, positional[2]!));
      const report = compareCanonRetention(canon, baseline, candidate, { minRetentionRatio: minRatio });
      if (json) {
        context.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        context.stdout.write(
          `${report.canonId} ${report.baselineModelId} -> ${report.candidateModelId}: retention=${report.retentionRatio} heldUp=${report.heldUp}\n`,
        );
      }
      return report.heldUp ? 0 : 2;
    }

    context.stderr.write(CANON_USAGE);
    return 1;
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
