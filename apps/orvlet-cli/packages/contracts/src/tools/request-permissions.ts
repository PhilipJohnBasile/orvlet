// RequestPermissions: the model asks the user, mid-turn, for more command sandbox access
// (specs/request-permissions-tool.md). The user decides; a grant lasts until the turn ends.

import { z } from "zod";
import { lazyToolJsonSchema } from "./json-schema.js";

export const REQUEST_PERMISSIONS_TOOL_NAME = "RequestPermissions";

export const RequestPermissionsInputSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .describe("Why this access is needed, shown to the user"),
    writableFolders: z
      .array(z.string().trim().min(1).max(4096))
      .max(8)
      .optional()
      .describe("Absolute paths of existing folders to write"),
    networkHosts: z
      .array(z.string().trim().min(1).max(260))
      .max(16)
      .optional()
      .describe("Hosts to reach, e.g. example.com or *.example.com"),
  })
  .strict();

export type RequestPermissionsInput = z.infer<typeof RequestPermissionsInputSchema>;
export const RequestPermissionsInputJsonSchema = lazyToolJsonSchema(RequestPermissionsInputSchema);

export const RequestPermissionsOutputSchema = z
  .object({
    /**
     * `granted`: the user allowed it for the rest of this turn. `denied`: the user said no.
     * `not-needed`: the sandbox already allows it (or no sandbox is enforced). `refused`: the
     * request was invalid or the administrator does not allow it; the user was not asked.
     */
    status: z.enum(["granted", "denied", "not-needed", "refused"]),
    writableFolders: z.array(z.string()),
    networkHosts: z.array(z.string()),
    message: z.string(),
  })
  .strict();

export type RequestPermissionsOutput = z.infer<typeof RequestPermissionsOutputSchema>;
export const RequestPermissionsOutputJsonSchema = lazyToolJsonSchema(RequestPermissionsOutputSchema);
