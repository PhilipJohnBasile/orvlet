import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, mkdir, open, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import type { PretrainingExperimentRequest } from "@orvlet/shared/train-and-export";
import { hashRegularFile } from "./trainingEvidenceFiles.js";

/**
 * Explicitly selected external route for a pretraining experiment (row 1564,
 * specs/small-model-pretraining-row1564.md, "External route"). Orvlet ships no provider: the
 * registry is empty unless the host supplies one, so an external selection is refused with a clear
 * reason until the owner configures a real provider account. This module owns only the admission
 * contract (explicit selection, exact upload scope, budget consent) and the provider interface; the
 * experiment directory, report validation and attestation stay in pretrainingExperimentRow1564.ts.
 */

export type ExternalRouteRefusalCode =
  | "no_provider_configured"
  | "unknown_provider"
  | "upload_scope_mismatch"
  | "quote_failed"
  | "over_budget";

export class ExternalRouteRefusal extends Error {
  constructor(
    readonly code: ExternalRouteRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = "ExternalRouteRefusal";
  }
}

export interface ExternalUploadFile {
  readonly role: "corpus" | "train" | "validation" | "test" | "tokenizer";
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface ExternalPretrainingRunInput {
  /** The only files that may leave this Mac. */
  readonly files: readonly ExternalUploadFile[];
  readonly request: PretrainingExperimentRequest;
  /** Directory the provider must leave the finished experiment in (report.json, splits, model, ...). */
  readonly outputDirectory: string;
  readonly budgetMaxCents: number;
  /**
   * Aborted when the user stops the job or Orvlet quits. A provider must cancel its remote run (and
   * so stop paid compute) when this fires; its result is discarded afterwards either way.
   */
  readonly signal: AbortSignal;
}

export interface ExternalPretrainingProvider {
  readonly id: string;
  readonly label: string;
  /** What the run would cost for exactly these files, before anything is uploaded. */
  quote(files: readonly ExternalUploadFile[], request: PretrainingExperimentRequest): Promise<{ cents: number }>;
  /** Uploads exactly `files`, runs the experiment and writes it to `outputDirectory`. */
  run(input: ExternalPretrainingRunInput): Promise<{ chargedCents: number }>;
}

export interface ExternalAdmission {
  readonly provider: ExternalPretrainingProvider;
  readonly files: readonly ExternalUploadFile[];
  readonly quotedCents: number;
  readonly budgetMaxCents: number;
}

/** The exact files an external run would upload, with digests. Symbolic links and non-files are refused. */
export async function planExternalUpload(request: PretrainingExperimentRequest): Promise<ExternalUploadFile[]> {
  const entries: Array<[ExternalUploadFile["role"], string]> = [];
  if (request.corpus.mode === "auto") entries.push(["corpus", request.corpus.path]);
  else {
    entries.push(["train", request.corpus.trainPath], ["validation", request.corpus.validationPath]);
    if (request.corpus.testPath) entries.push(["test", request.corpus.testPath]);
  }
  if (request.tokenizer.tokenizerPath) entries.push(["tokenizer", request.tokenizer.tokenizerPath]);
  const files: ExternalUploadFile[] = [];
  for (const [role, path] of entries) {
    let sha256: string;
    try {
      sha256 = await hashRegularFile(path);
    } catch {
      throw new ExternalRouteRefusal("upload_scope_mismatch", `The ${role} file ${basename(path)} is missing, a symbolic link or not a regular file, so it cannot be offered for upload.`);
    }
    files.push({ role, path, sha256, bytes: (await stat(path)).size });
  }
  return files;
}

/**
 * Admits an external run or refuses it before any byte is read for upload and before a job exists.
 * A local route never reaches this function.
 */
export async function admitExternalRoute(
  request: PretrainingExperimentRequest,
  providers: readonly ExternalPretrainingProvider[],
): Promise<ExternalAdmission> {
  const route = request.route;
  if (route.kind !== "external") throw new Error("admitExternalRoute needs an external route.");
  if (providers.length === 0) {
    throw new ExternalRouteRefusal(
      "no_provider_configured",
      "No external compute provider is configured in this build, so nothing can be uploaded. Run the experiment locally, or configure a provider first.",
    );
  }
  const provider = providers.find((item) => item.id === route.providerId);
  if (!provider) throw new ExternalRouteRefusal("unknown_provider", `The selected provider (${route.providerId}) is not one of the configured providers.`);
  const files = await planExternalUpload(request);
  const planned = [...new Set(files.map((file) => file.sha256))].sort();
  const approved = [...new Set(route.uploadScope.approvedFileSha256)].sort();
  if (planned.length !== approved.length || planned.some((value, index) => value !== approved[index])) {
    throw new ExternalRouteRefusal(
      "upload_scope_mismatch",
      `The approved upload scope (${approved.length} file digests) does not match the files this experiment would upload (${planned.length}). Review the upload list and approve it again.`,
    );
  }
  let quotedCents: number;
  try {
    quotedCents = (await provider.quote(files, request)).cents;
  } catch (error) {
    throw new ExternalRouteRefusal("quote_failed", `${provider.label} could not quote this run: ${error instanceof Error ? error.message : String(error)}`.slice(0, 400));
  }
  if (!Number.isInteger(quotedCents) || quotedCents < 0) throw new ExternalRouteRefusal("quote_failed", `${provider.label} returned an invalid quote.`);
  if (quotedCents > route.budget.maxCents) {
    throw new ExternalRouteRefusal("over_budget", `${provider.label} quoted ${quotedCents} cents, above the approved ${route.budget.maxCents} cent ceiling. Nothing was uploaded.`);
  }
  return { provider, files, quotedCents, budgetMaxCents: route.budget.maxCents };
}

/**
 * Copies each approved file into a private upload directory while hashing the bytes read, refuses
 * when a digest differs from the approved one (the file changed after admission), then re-hashes the
 * staged copy. The provider receives only these read-only copies (paths in `files` and in the
 * returned request), so the bytes that leave the Mac are the bytes whose digests were approved and
 * are recorded in `route.json`.
 */
export async function stageExternalUpload(
  files: readonly ExternalUploadFile[],
  request: PretrainingExperimentRequest,
  uploadDirectory: string,
): Promise<{ files: ExternalUploadFile[]; request: PretrainingExperimentRequest }> {
  if (!constants.O_NOFOLLOW) throw new Error("The filesystem cannot safely reject symbolic links.");
  await mkdir(uploadDirectory, { recursive: true, mode: 0o700 });
  const staged: ExternalUploadFile[] = [];
  for (const file of files) {
    const target = join(uploadDirectory, `${file.role}-${file.sha256.slice(0, 16)}${extname(file.path).slice(0, 12)}`);
    const changed = () =>
      new ExternalRouteRefusal("upload_scope_mismatch", `The ${file.role} file ${basename(file.path)} changed after its upload was approved, so nothing was uploaded. Review the upload list and approve it again.`);
    const source = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => {
      throw changed();
    });
    const destination = await open(target, "wx", 0o600);
    try {
      const before = await source.stat();
      if (!before.isFile()) throw changed();
      const hash = createHash("sha256");
      let bytes = 0;
      for await (const chunk of source.createReadStream({ autoClose: false })) {
        const buffer = chunk as Buffer;
        hash.update(buffer);
        bytes += buffer.length;
        await destination.write(buffer);
      }
      const after = await source.stat();
      if (hash.digest("hex") !== file.sha256 || bytes !== file.bytes || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ino !== before.ino) throw changed();
    } finally {
      await source.close();
      await destination.close();
    }
    await chmod(target, 0o400);
    // Immediately before the provider runs, the staged copy must still carry the approved digest.
    if ((await hashRegularFile(target).catch(() => "")) !== file.sha256) throw changed();
    staged.push({ ...file, path: target });
  }
  const pathOf = (role: ExternalUploadFile["role"]) => staged.find((item) => item.role === role)?.path;
  const corpus = request.corpus;
  const nextCorpus =
    corpus.mode === "auto"
      ? { ...corpus, path: pathOf("corpus") ?? corpus.path }
      : { ...corpus, trainPath: pathOf("train") ?? corpus.trainPath, validationPath: pathOf("validation") ?? corpus.validationPath, ...(corpus.testPath ? { testPath: pathOf("test") ?? corpus.testPath } : {}) };
  const tokenizerPath = pathOf("tokenizer");
  return {
    files: staged,
    request: { ...request, corpus: nextCorpus, tokenizer: tokenizerPath ? { ...request.tokenizer, tokenizerPath } : request.tokenizer } as PretrainingExperimentRequest,
  };
}

/**
 * Read-only preview for the Train card: the files an external run would upload (names, roles,
 * digests, sizes) and the provider's quote. Nothing is uploaded and no job is created.
 */
export async function planExternalRoute(
  request: PretrainingExperimentRequest,
  providers: readonly ExternalPretrainingProvider[],
  providerId: string,
): Promise<{ providerId: string; providerLabel: string; quoteCents: number; files: { role: string; name: string; sha256: string; bytes: number }[] }> {
  const provider = providers.find((item) => item.id === providerId);
  if (!provider) {
    throw new ExternalRouteRefusal(
      providers.length === 0 ? "no_provider_configured" : "unknown_provider",
      providers.length === 0 ? "No external compute provider is configured in this build." : `The selected provider (${providerId}) is not one of the configured providers.`,
    );
  }
  const files = await planExternalUpload(request);
  let cents: number;
  try {
    cents = (await provider.quote(files, request)).cents;
  } catch (error) {
    throw new ExternalRouteRefusal("quote_failed", `${provider.label} could not quote this run: ${error instanceof Error ? error.message : String(error)}`.slice(0, 400));
  }
  if (!Number.isInteger(cents) || cents < 0) throw new ExternalRouteRefusal("quote_failed", `${provider.label} returned an invalid quote.`);
  return { providerId: provider.id, providerLabel: provider.label, quoteCents: cents, files: files.map((file) => ({ role: file.role, name: basename(file.path), sha256: file.sha256, bytes: file.bytes })) };
}
