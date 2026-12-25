// Engine builds (specs/agent-built-inference-engines.md, "Candidate lifecycle"): run records under
// Orvlet-owned run storage, outside every project and model folder. Frozen runs, candidates,
// evaluations and seals are write-once; a sealed package is made read-only and verified by hash.
import { createHash } from "node:crypto";
import { chmod, mkdir, open, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  attemptRecordSchema,
  candidateRecordSchema,
  canonicalJson,
  evaluationSchema,
  frozenRunSchema,
  runStateSchema,
  sealManifestSchema,
  type AttemptRecord,
  type CandidateRecord,
  type EngineBuildEvaluation,
  type EngineBuildRunState,
  type FrozenRun,
  type SealManifest,
} from "../domain/engineBuildModel.js";
import type { EngineBuildStorePort } from "../app/ports.js";

/** A package file is flat, or a kernel source under `kernels/`. */
const PACKAGE_PATH = /^(?:kernels\/[A-Za-z0-9_-]{1,96}\.metal|[A-Za-z0-9._-]+)$/;
const SAFE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

function sha256(contents: string | Buffer): string {
  return createHash("sha256").update(contents).digest("hex");
}

async function writeOnce(path: string, contents: string): Promise<void> {
  const handle = await open(path, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") throw new Error(`Refusing to replace the immutable record ${path}.`);
    throw error;
  });
  try { await handle.writeFile(contents); } finally { await handle.close(); }
}

async function writeReplace(path: string, contents: string): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, contents, { mode: 0o600 });
  await rename(temporary, path);
}

async function readJsonFiles<T>(directory: string, parse: (value: unknown) => T): Promise<T[]> {
  const names = await readdir(directory).catch(() => [] as string[]);
  const values: T[] = [];
  for (const name of names.filter((item) => item.endsWith(".json")).sort()) {
    values.push(parse(JSON.parse(await readFile(join(directory, name), "utf8"))));
  }
  return values;
}

export class EngineBuildFileStore implements EngineBuildStorePort {
  constructor(private readonly root: string) {}

  private runDir(runId: string): string {
    if (!SAFE_ID.test(runId)) throw new Error("Invalid run id.");
    return join(this.root, "runs", runId);
  }

  async createRun(run: FrozenRun, state: EngineBuildRunState): Promise<void> {
    const directory = this.runDir(run.runId);
    await mkdir(join(this.root, "runs"), { recursive: true, mode: 0o700 });
    await mkdir(directory, { mode: 0o700 });
    for (const sub of ["candidates", "attempts", "evaluations", "packages"]) await mkdir(join(directory, sub), { mode: 0o700 });
    await writeOnce(join(directory, "frozen-run.json"), `${JSON.stringify(frozenRunSchema.parse(run), null, 2)}\n`);
    await chmod(join(directory, "frozen-run.json"), 0o400);
    await writeReplace(join(directory, "state.json"), `${JSON.stringify(runStateSchema.parse(state), null, 2)}\n`);
  }

  async readRun(runId: string): Promise<{ run: FrozenRun; state: EngineBuildRunState } | null> {
    const directory = this.runDir(runId);
    const run = await readFile(join(directory, "frozen-run.json"), "utf8").catch(() => null);
    if (run === null) return null;
    const state = await readFile(join(directory, "state.json"), "utf8");
    return { run: frozenRunSchema.parse(JSON.parse(run)), state: runStateSchema.parse(JSON.parse(state)) };
  }

  async listRuns(): Promise<string[]> {
    return (await readdir(join(this.root, "runs")).catch(() => [] as string[])).filter((name) => SAFE_ID.test(name)).sort();
  }

  async writeState(state: EngineBuildRunState): Promise<void> {
    await writeReplace(join(this.runDir(state.runId), "state.json"), `${JSON.stringify(runStateSchema.parse(state), null, 2)}\n`);
  }

  async createCandidate(candidate: CandidateRecord): Promise<void> {
    const path = join(this.runDir(candidate.runId), "candidates", `${candidate.candidateId}.json`);
    await writeOnce(path, `${JSON.stringify(candidateRecordSchema.parse(candidate), null, 2)}\n`);
    await chmod(path, 0o400);
  }

  async listCandidates(runId: string): Promise<CandidateRecord[]> {
    const candidates = await readJsonFiles(join(this.runDir(runId), "candidates"), (value) => candidateRecordSchema.parse(value));
    return candidates.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  async writeAttempt(attempt: AttemptRecord): Promise<void> {
    const path = join(this.runDir(attempt.runId), "attempts", `${attempt.attemptId}.json`);
    const previous = await readFile(path, "utf8").then((text) => attemptRecordSchema.parse(JSON.parse(text))).catch(() => null);
    if (previous && previous.status !== "reserved") throw new Error(`Attempt ${attempt.attemptId} is already settled.`);
    if (!previous && attempt.status !== "reserved") throw new Error(`Attempt ${attempt.attemptId} was never reserved.`);
    if (previous && (previous.candidateId !== attempt.candidateId || previous.reservedAt !== attempt.reservedAt)) {
      throw new Error(`Attempt ${attempt.attemptId} changed identity.`);
    }
    await writeReplace(path, `${JSON.stringify(attemptRecordSchema.parse(attempt), null, 2)}\n`);
  }

  async listAttempts(runId: string): Promise<AttemptRecord[]> {
    const attempts = await readJsonFiles(join(this.runDir(runId), "attempts"), (value) => attemptRecordSchema.parse(value));
    return attempts.sort((left, right) => left.reservedAt.localeCompare(right.reservedAt));
  }

  async writeEvaluation(runId: string, evaluation: EngineBuildEvaluation): Promise<void> {
    const path = join(this.runDir(runId), "evaluations", `${evaluation.attemptId}.json`);
    await writeOnce(path, `${JSON.stringify(evaluationSchema.parse(evaluation), null, 2)}\n`);
    await chmod(path, 0o400);
  }

  async listEvaluations(runId: string): Promise<EngineBuildEvaluation[]> {
    const directory = join(this.runDir(runId), "evaluations");
    const names = (await readdir(directory).catch(() => [] as string[])).filter((name) => name.endsWith(".json"));
    const dated = await Promise.all(names.map(async (name) => ({ name, at: (await stat(join(directory, name))).mtimeMs })));
    const values: EngineBuildEvaluation[] = [];
    for (const { name } of dated.sort((left, right) => left.at - right.at)) {
      values.push(evaluationSchema.parse(JSON.parse(await readFile(join(directory, name), "utf8"))));
    }
    return values;
  }

  async sealPackage(runId: string, manifest: Omit<SealManifest, "files" | "packageDigest">, files: Array<{ path: string; contents: string }>): Promise<SealManifest> {
    if (!SAFE_ID.test(manifest.candidateId)) throw new Error("Invalid candidate id.");
    const directory = join(this.runDir(runId), "packages", manifest.candidateId);
    await mkdir(directory, { mode: 0o700 });
    const recorded: SealManifest["files"] = [];
    for (const file of [...files].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))) {
      if (!PACKAGE_PATH.test(file.path) || file.path === "seal.json") throw new Error(`Invalid package path ${file.path}.`);
      const path = join(directory, file.path);
      if (file.path.startsWith("kernels/")) await mkdir(join(directory, "kernels"), { recursive: true, mode: 0o700 });
      await writeOnce(path, file.contents);
      await chmod(path, 0o400);
      recorded.push({ path: file.path, bytes: Buffer.byteLength(file.contents), sha256: sha256(file.contents) });
    }
    const packageDigest = sha256(canonicalJson({ ...manifest, files: recorded }));
    const sealed = sealManifestSchema.parse({ ...manifest, files: recorded, packageDigest });
    const sealPath = join(directory, "seal.json");
    await writeOnce(sealPath, `${JSON.stringify(sealed, null, 2)}\n`);
    await chmod(sealPath, 0o400);
    if (recorded.some((file) => file.path.startsWith("kernels/"))) await chmod(join(directory, "kernels"), 0o500);
    await chmod(directory, 0o500);
    return sealed;
  }

  async readSeal(runId: string, candidateId: string): Promise<SealManifest | null> {
    if (!SAFE_ID.test(candidateId)) return null;
    const text = await readFile(join(this.runDir(runId), "packages", candidateId, "seal.json"), "utf8").catch(() => null);
    return text === null ? null : sealManifestSchema.parse(JSON.parse(text));
  }

  async verifySeal(runId: string, candidateId: string): Promise<boolean> {
    const manifest = await this.readSeal(runId, candidateId);
    if (!manifest) return false;
    const directory = join(this.runDir(runId), "packages", candidateId);
    const present = (await readdir(directory)).filter((name) => name !== "seal.json" && name !== "kernels").sort();
    const kernels = (await readdir(join(directory, "kernels")).catch(() => [] as string[])).map((name) => `kernels/${name}`);
    present.push(...kernels);
    present.sort();
    if (canonicalJson(present) !== canonicalJson(manifest.files.map((file) => file.path).sort())) return false;
    for (const file of manifest.files) {
      if (sha256(await readFile(join(directory, file.path))) !== file.sha256) return false;
    }
    const { files, packageDigest, ...rest } = manifest;
    return sha256(canonicalJson({ ...rest, files })) === packageDigest;
  }
}
