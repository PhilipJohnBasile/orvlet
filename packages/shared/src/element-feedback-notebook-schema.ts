// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Snapshot schema of a Jupyter notebook for element feedback (specs/notebook-viewer.md).
import { z } from "zod";

/** Jupyter notebook: its cells with sanitized, size-bounded outputs. */
export const elementNotebookSnapshotSchema = z
      .object({
        language: z.string(),
        cells: z.array(
          z
            .object({
              id: z.string(),
              kind: z.enum(["markdown", "code", "raw"]),
              source: z.string(),
              executionCount: z.number().nullable(),
              outputs: z.array(
                z.discriminatedUnion("type", [
                  z.object({ type: z.literal("text"), text: z.string() }).strict(),
                  z.object({ type: z.literal("image"), mediaType: z.enum(["image/png", "image/jpeg", "image/gif"]), base64: z.string() }).strict(),
                  z.object({ type: z.literal("svg"), source: z.string() }).strict(),
                  z.object({ type: z.literal("html"), html: z.string() }).strict(),
                  z.object({ type: z.literal("json"), text: z.string() }).strict(),
                ]),
              ),
            })
            .strict(),
        ),
      })
      .strict();
