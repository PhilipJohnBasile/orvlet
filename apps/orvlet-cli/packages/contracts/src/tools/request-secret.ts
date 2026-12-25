// RequestSecret: the agent asks the user for one or more named secrets
// (specs/agent-secret-requests.md, row 3127, Wave 1E). The model never sees any entered or
// resolved value: it receives a one-use, project-bound reference, mode-0600 file path(s),
// or one plain note.

import {
  SECRET_REQUEST_LABEL_MAX,
  SECRET_REQUEST_PLACEHOLDER_MAX,
  SECRET_REQUEST_REASON_MAX,
  SECRET_REQUEST_VALUE_MAX,
  secretRequestFieldsSchema,
  secretRequestUrlSchema,
  validateSecretRequestOptions,
} from "@orvlet/shared/secret-request-schema";
import { z } from "zod";
import { lazyToolJsonSchema } from "./json-schema.js";

export const REQUEST_SECRET_TOOL_NAME = "RequestSecret";

export const RequestSecretInputSchema = z
  .object({
    label: z
      .string()
      .trim()
      .min(1)
      .max(SECRET_REQUEST_LABEL_MAX)
      .describe("What the secret is, for example 'Stripe test API key'"),
    reason: z
      .string()
      .trim()
      .min(1)
      .max(SECRET_REQUEST_REASON_MAX)
      .describe("Why it is needed, shown to the user"),
    delivery: z
      .enum(["reference", "file"])
      .optional()
      .describe(
        "reference (default): a {{secret:id}} placeholder usable once in an approved command; file: private mode-0600 file path(s) for the next command",
      ),
    placeholder: z
      .string()
      .trim()
      .min(1)
      .max(SECRET_REQUEST_PLACEHOLDER_MAX)
      .optional()
      .describe("Optional placeholder hint for a single-value card"),
    url: secretRequestUrlSchema
      .optional()
      .describe("Optional https:// or http:// loopback sign-in/setup page URL shown as a button on the card"),
    fields: secretRequestFieldsSchema
      .optional()
      .describe(
        'Multi-value card fields (e.g. email with secret: false + password with secret: true). Requires delivery: "file"; returns a per-field `files` map.',
      ),
    value: z
      .string()
      .min(1)
      .max(SECRET_REQUEST_VALUE_MAX)
      .optional()
      .describe(
        "Direct handoff of a secret the user already pasted in chat into a reference or private file without showing a redundant card. Never echoed back.",
      ),
  })
  .strict()
  .superRefine((input, ctx) => {
    validateSecretRequestOptions(input, ctx);
  });
export type RequestSecretInput = z.infer<typeof RequestSecretInputSchema>;
export const RequestSecretInputJsonSchema = lazyToolJsonSchema(RequestSecretInputSchema);

export const RequestSecretOutputSchema = z
  .object({
    status: z.enum(["provided", "declined", "cancelled", "timeout", "unavailable"]),
    delivery: z.enum(["reference", "file"]).optional(),
    /** `{{secret:<id>}}`, usable once, only in this project, for 24 hours. */
    reference: z.string().optional(),
    /** A file only the user can read, removed after the next command that names it. */
    path: z.string().optional(),
    /** Multi-field file delivery: one mode-0600 file path per declared field name. */
    files: z.record(z.string(), z.string().min(1)).optional(),
    expiresAt: z.number().optional(),
    message: z.string(),
  })
  .strict();
export type RequestSecretOutput = z.infer<typeof RequestSecretOutputSchema>;
export const RequestSecretOutputJsonSchema = lazyToolJsonSchema(RequestSecretOutputSchema);
