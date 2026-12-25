import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

// CsvFanout (specs/subagent-delegation-controls.md, "CSV fan-out"): one subagent per row of a CSV
// file, with a row template, progress and an ETA, and an output CSV that holds each row's result.

export const CSV_FANOUT_TOOL_NAME = "CsvFanout";
export const CSV_FANOUT_DEFAULT_CONCURRENCY = 4;
export const CSV_FANOUT_MAX_CONCURRENCY = 16;
export const CSV_FANOUT_DEFAULT_MAX_ROWS = 200;
export const CSV_FANOUT_MAX_ROWS = 1000;

export const CsvFanoutInputSchema = z
  .object({
    input_csv: z.string().trim().min(1).max(4096).describe("Path of the CSV file to read. The first line holds the column names."),
    file_path: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .describe("Path of the output CSV to write: every input column plus the result, status and error of each row."),
    prompt_template: z
      .string()
      .min(1)
      .max(8000)
      .describe("The task for one row. Write {{column}} where a column's value belongs, for example 'Summarize {{url}} in one sentence.'"),
    subagent_type: z.string().trim().min(1).max(100).optional().describe("The agent type to run each row (default general-purpose)."),
    max_concurrency: contractInteger()
      .min(1)
      .max(CSV_FANOUT_MAX_CONCURRENCY)
      .optional()
      .describe(`How many rows run at the same time (default ${CSV_FANOUT_DEFAULT_CONCURRENCY}); never above the task's running-subagent limit.`),
    max_rows: contractInteger()
      .min(1)
      .max(CSV_FANOUT_MAX_ROWS)
      .optional()
      .describe(`Refuse files with more rows than this (default ${CSV_FANOUT_DEFAULT_MAX_ROWS}).`),
    overwrite: z.boolean().optional().describe("Replace the output file when it already exists."),
  })
  .strict();

export const CsvFanoutOutputSchema = z
  .object({
    rows: contractInteger().nonnegative(),
    succeeded: contractInteger().nonnegative(),
    failed: contractInteger().nonnegative(),
    cancelled: contractInteger().nonnegative(),
    output_csv: z.string(),
    elapsed_ms: contractInteger().nonnegative(),
    message: z.string(),
  })
  .strict();

export type CsvFanoutInput = z.infer<typeof CsvFanoutInputSchema>;
export type CsvFanoutOutput = z.infer<typeof CsvFanoutOutputSchema>;
export const CsvFanoutInputJsonSchema = lazyToolJsonSchema(CsvFanoutInputSchema);
export const CsvFanoutOutputJsonSchema = lazyToolJsonSchema(CsvFanoutOutputSchema);
