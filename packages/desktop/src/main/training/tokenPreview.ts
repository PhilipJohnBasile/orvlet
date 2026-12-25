// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Main's side of the training token preview (row 2800, specs/train-token-preview-row2800.md). One short
 * worker process per request (`orvlet_token_preview.py <request.json>`), started through the same supervised
 * training process (own process group, offline environment). The worker loads only the model's tokenizer; Main
 * validates its result against the shared schema before the UI sees it, and keeps no preview state.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tokenPreviewSchema, type PreviewTokensRequest, type TokenPreview } from "@orvlet/shared/train-and-export";
import { trainingChildEnvironment, type StartTrainingProcess } from "./trainingProcess.js";

export interface TokenPreviewDeps {
  readonly startProcess: StartTrainingProcess;
  /** The training worker script; the preview helper sits beside it. */
  readonly workerScript: string;
  readonly env: NodeJS.ProcessEnv;
  /** `{trainingRoot}/token-preview` */
  readonly root: string;
}

export async function previewTokens(
  deps: TokenPreviewDeps,
  python: string,
  input: { readonly modelPath: string; readonly rows: string; readonly request: PreviewTokensRequest },
): Promise<TokenPreview> {
  await mkdir(deps.root, { recursive: true, mode: 0o700 });
  const stamp = `${Date.now()}-${randomBytes(3).toString("hex")}`;
  const dataPath = join(deps.root, `${stamp}.jsonl`);
  const requestPath = join(deps.root, `${stamp}.json`);
  const resultPath = join(deps.root, `${stamp}.result.json`);
  await writeFile(dataPath, input.rows, { mode: 0o600 });
  await writeFile(
    requestPath,
    JSON.stringify({
      modelPath: input.modelPath,
      dataPath,
      maxSequenceLength: input.request.maxSequenceLength,
      maskPrompt: input.request.maskPrompt,
      sequencePacking: input.request.sequencePacking,
      batchSize: input.request.batchSize,
      resultPath,
    }),
    { mode: 0o600 },
  );
  let error: string | undefined;
  try {
    const child = deps.startProcess({
      command: python,
      args: ["-E", "-s", "-B", join(dirname(deps.workerScript), "orvlet_token_preview.py"), requestPath],
      cwd: deps.root,
      env: trainingChildEnvironment(deps.env),
      logFile: join(deps.root, "worker.log"),
      onLine: (line) => {
        try {
          const event = JSON.parse(line) as { event?: unknown; message?: unknown };
          if (event.event === "error" && typeof event.message === "string") error = event.message;
        } catch {
          // Not an event line.
        }
      },
    });
    const exit = await child.exited;
    if (exit.spawnError) throw new Error(`${python} could not be started: ${exit.spawnError}`);
    if (exit.code !== 0) throw new Error(error ?? `The token preview worker ended without finishing (exit code ${exit.code ?? "unknown"}).`);
    return tokenPreviewSchema.parse(JSON.parse(await readFile(resultPath, "utf8")));
  } finally {
    await Promise.all([dataPath, requestPath, resultPath].map((path) => rm(path, { force: true })));
  }
}
