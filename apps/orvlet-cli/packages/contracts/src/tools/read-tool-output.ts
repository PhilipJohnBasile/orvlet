import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

// ReadToolOutput (specs/local-model-agent-aids.md "Exact original by hash"): returns the exact saved
// original of a large tool output, in full or by line range, identified by the SHA-256 the reduced
// view named. Only outputs this session saved are found, and the file must still hash to that value.

export const READ_TOOL_OUTPUT_TOOL_NAME = "ReadToolOutput";

export const ReadToolOutputInputSchema = z
  .object({
    sha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/, "sha256 must be 64 lowercase hexadecimal characters")
      .describe("The sha256 named in a reduced tool output."),
    start_line: contractInteger()
      .min(1)
      .optional()
      .describe("First line to return (1-based). Omit both lines for the whole output."),
    end_line: contractInteger()
      .min(1)
      .optional()
      .describe("Last line to return, inclusive. Defaults to the last line."),
  })
  .strict();

export type ReadToolOutputInput = z.infer<typeof ReadToolOutputInputSchema>;

export const ReadToolOutputInputJsonSchema = lazyToolJsonSchema(ReadToolOutputInputSchema);

export const ReadToolOutputOutputSchema = z
  .object({
    sha256: z.string(),
    path: z.string(),
    totalLines: contractInteger().nonnegative(),
    startLine: contractInteger().nonnegative(),
    endLine: contractInteger().nonnegative(),
    content: z.string(),
  })
  .strict();

export type ReadToolOutputOutput = z.infer<typeof ReadToolOutputOutputSchema>;

export const ReadToolOutputOutputJsonSchema = lazyToolJsonSchema(ReadToolOutputOutputSchema);
