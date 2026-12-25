// The `git.open` bridge request (specs/git-cli-open.md), split from mcp-bridge.ts for file size.
import { z } from "zod";
import { ideWorkspaceFolderSchema } from "./ide-context.js";

export const MCP_BRIDGE_GIT_VIEWS = ["history", "commit", "compare", "blame", "conflicts"] as const;
export type McpBridgeGitView = (typeof MCP_BRIDGE_GIT_VIEWS)[number];
const gitCommitIdSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u, "must be a full commit id");
const gitRepositoryPathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (value) =>
      !value.startsWith("/") &&
      !value.includes("\0") &&
      // eslint-disable-next-line no-control-regex -- Paths from another process must not carry controls.
      !/[\x00-\x1f\x7f]/u.test(value) &&
      value.split("/").every((segment) => segment !== ".." && segment !== "." && segment !== ""),
    "must be a repository-relative path",
  );

export function mcpBridgeGitOpenParamsSchema() {
  return z
    .object({
      workspace: ideWorkspaceFolderSchema,
      cwd: ideWorkspaceFolderSchema,
      view: z.enum(MCP_BRIDGE_GIT_VIEWS),
      commit: gitCommitIdSchema.optional(),
      from: gitCommitIdSchema.optional(),
      to: gitCommitIdSchema.optional(),
      path: gitRepositoryPathSchema.optional(),
    })
    .strict()
    .superRefine((value, context) => {
      const needs: Record<McpBridgeGitView, Array<"commit" | "from" | "to" | "path">> = {
        history: [],
        commit: ["commit"],
        compare: ["from", "to"],
        blame: ["path"],
        conflicts: [],
      };
      const required = needs[value.view];
      for (const key of ["commit", "from", "to", "path"] as const) {
        const present = value[key] !== undefined;
        if (present !== required.includes(key)) {
          context.addIssue({
            code: "custom",
            path: [key],
            message: present ? `not used by the ${value.view} view` : `required by the ${value.view} view`,
          });
        }
      }
    });
}

