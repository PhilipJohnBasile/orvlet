// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import { z } from "zod";

const absolutePath = z.string().min(1).max(4096).startsWith("/");

/**
 * Per-path recipe requantization (specs/orvlet-engine-recipe-requantization-row-1712.md): a Library
 * model, or a Hugging Face repository at one pinned commit converted shard by shard above a free-disk
 * floor. The engine verifies the recorded quantization against the packed tensors before staging.
 */
export function quantizeMlxRecipeRequestSchemaFor<Name extends z.ZodTypeAny, Model extends z.ZodTypeAny>(trainingOutputNameSchema: Name, modelId: Model, acknowledgeLicenses: z.ZodOptional<z.ZodArray<z.ZodString>>) {
  return z.object({
    op: z.literal("quantizeMlxRecipe"),
    name: trainingOutputNameSchema,
    recipePath: absolutePath,
    model: modelId.optional(),
    repository: z.string().max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/u).optional(),
    revision: z.string().regex(/^[0-9a-f]{40}$/u).optional(),
    imatrixPath: absolutePath.optional(),
    freeDiskFloorGb: z.number().min(0).max(100_000).optional(),
    acknowledgeLicenses,
  }).strict();
}

/** Exactly one source: a Library model, or a repository with its pinned commit. */
export function checkQuantizeMlxRecipeRequest(
  request: { model?: unknown; repository?: string; revision?: string },
  context: z.RefinementCtx,
): void {
  const hub = request.repository !== undefined || request.revision !== undefined;
  if (hub && (request.repository === undefined || request.revision === undefined)) {
    context.addIssue({ code: "custom", path: ["revision"], message: "A Hugging Face source needs both its repository and a 40-character commit." });
  }
  if (hub === (request.model !== undefined)) {
    context.addIssue({ code: "custom", path: ["model"], message: "Choose either a Library model or a pinned Hugging Face repository." });
  }
}
