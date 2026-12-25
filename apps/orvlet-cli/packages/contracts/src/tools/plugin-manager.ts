import { z } from "zod";
import { contractUuid } from "../schema-string.js";
import { contractInteger } from "../schema-integer.js";
import type { OrvletPluginContentReview } from "@orvlet/shared";
import { lazyToolJsonSchema } from "./json-schema.js";

// Keep this wire shape aligned with the Host protocol while preserving the CLI validation contract.
// The shared Host schema remains owned by its existing boundary.
const PluginContentReviewSchema = z.object({
  reviewId: contractUuid(),
  expiresAt: contractInteger().positive(),
  complete: z.boolean(),
  plugins: z.array(z.object({
    id: z.string().min(1).max(512),
    digest: z.string().regex(/^[a-f0-9]{64}$/u),
    complete: z.boolean(),
    files: z.array(z.object({
      path: z.string().max(4096),
      sha256: z.string().regex(/^[a-f0-9]{64}$/u),
      bytes: contractInteger().nonnegative(),
      mode: contractInteger().min(0).max(4095),
      inspection: z.enum(["text", "opaque", "git-metadata"]),
    }).strict()).max(256),
    findings: z.array(z.object({
      path: z.string().max(4096),
      line: contractInteger().positive(),
      rule: z.string().max(80),
      explanation: z.string().max(512),
    }).strict()).max(1000),
    issues: z.array(z.object({ path: z.string().max(4096), reason: z.string().max(512) }).strict()).max(4096),
  }).strict()).max(16),
}).strict();

// PluginManager (specs/plugin-manager-tool.md): lists and searches locally installed plugins and
// the marketplaces the user added, and installs, enables, disables or removes a plugin only after
// the user approved the exact plan shown in the approval.

export const PLUGIN_MANAGER_TOOL_NAME = "PluginManager";

export const PLUGIN_MANAGER_ACTIONS = ["list", "search", "info", "install", "enable", "disable", "remove"] as const;
export type PluginManagerAction = (typeof PLUGIN_MANAGER_ACTIONS)[number];

/** Actions that change plugins; each one asks with the `plugin-change` options policy. */
export const PLUGIN_MANAGER_CHANGE_ACTIONS = ["install", "enable", "disable", "remove"] as const;
export type PluginManagerChangeAction = (typeof PLUGIN_MANAGER_CHANGE_ACTIONS)[number];

export function isPluginManagerChangeAction(value: unknown): value is PluginManagerChangeAction {
  return (PLUGIN_MANAGER_CHANGE_ACTIONS as readonly unknown[]).includes(value);
}

const pluginIdSchema = z
  .string()
  .trim()
  .min(3)
  .max(260)
  .regex(/^[^@\s]+@[^@\s]+$/, "Use the form name@marketplace.");

export const PluginPlanHookSchema = z
  .object({ event: z.string(), matcher: z.string().optional(), command: z.string() })
  .strict();

export const PluginPlanServerSchema = z
  .object({
    name: z.string(),
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
    url: z.string().optional(),
  })
  .strict();

export const PluginPlanEntrySchema = z
  .object({
    id: z.string(),
    marketplace: z.string(),
    version: z.string().optional(),
    description: z.string().optional(),
    /** The marketplace's own source, e.g. `github:owner/repo` or a local folder. */
    marketplaceSource: z.string().optional(),
    /** Where this plugin's files come from. */
    source: z.string(),
    installed: z.boolean(),
    enabled: z.boolean(),
    /** False when the plugin's files are not on this Mac yet, so its components cannot be shown. */
    componentsKnown: z.boolean(),
    note: z.string().optional(),
    skills: z.array(z.string()),
    commands: z.array(z.string()),
    agents: z.array(z.string()),
    hooks: z.array(PluginPlanHookSchema),
    mcpServers: z.array(PluginPlanServerSchema),
    lspServers: z.array(PluginPlanServerSchema),
  })
  .strict();
export type PluginPlanEntry = z.infer<typeof PluginPlanEntrySchema>;

export const PluginChangePlanSchema = z
  .object({
    action: z.enum(PLUGIN_MANAGER_CHANGE_ACTIONS),
    plugin: z.string(),
    /** True when the plugin is already in the requested state; nothing runs and nothing is asked. */
    noChange: z.boolean(),
    summary: z.string(),
    /** `install` only: whether the plugin is enabled right after installing. */
    enableAfterInstall: z.boolean().optional(),
    /** `install` only: the complete, host-retained scan report required for the second approval. */
    contentReview: PluginContentReviewSchema.optional(),
    plugins: z.array(PluginPlanEntrySchema),
    /** SHA-256 of the canonical plan; the handler refuses when the current state gives another. */
    digest: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
export type PluginChangePlan = z.infer<typeof PluginChangePlanSchema>;
export type PluginManagerContentReview = OrvletPluginContentReview;

export const PluginManagerInputSchema = z
  .object({
    action: z
      .enum(PLUGIN_MANAGER_ACTIONS)
      .describe(
        "list: installed plugins and added marketplaces. search: find plugins in the added marketplaces. info: what installing or enabling a plugin would add. install / enable / disable / remove: change a plugin (the user must approve each change).",
      ),
    query: z.string().trim().min(1).max(200).optional().describe("search only: words to look for."),
    plugin: pluginIdSchema.optional().describe("info, install, enable, disable, remove: the plugin as name@marketplace."),
    plan: PluginChangePlanSchema.optional().describe("Filled in by Orvlet before the approval; any value you send is replaced."),
  })
  .strict();
export type PluginManagerInput = z.infer<typeof PluginManagerInputSchema>;
export const PluginManagerInputJsonSchema = lazyToolJsonSchema(PluginManagerInputSchema);

export const PluginManagerInstalledSchema = z
  .object({
    id: z.string(),
    version: z.string().optional(),
    enabled: z.boolean(),
    description: z.string().optional(),
    components: z.array(z.string()),
  })
  .strict();

export const PluginManagerMarketplaceSchema = z
  .object({ id: z.string(), source: z.string(), fetched: z.boolean(), pluginCount: contractInteger().nonnegative() })
  .strict();

export const PluginManagerSearchHitSchema = z
  .object({
    id: z.string(),
    description: z.string().optional(),
    version: z.string().optional(),
    installed: z.boolean(),
    category: z.string().optional(),
  })
  .strict();

export const PluginManagerOutputSchema = z
  .object({
    status: z.enum(["success", "unchanged", "failed", "review-required"]),
    action: z.enum(PLUGIN_MANAGER_ACTIONS),
    message: z.string(),
    installed: z.array(PluginManagerInstalledSchema).optional(),
    marketplaces: z.array(PluginManagerMarketplaceSchema).optional(),
    results: z.array(PluginManagerSearchHitSchema).optional(),
    plan: PluginChangePlanSchema.optional(),
    diagnostics: z.array(z.string()).optional(),
  })
  .strict();
export type PluginManagerOutput = z.infer<typeof PluginManagerOutputSchema>;
export const PluginManagerOutputJsonSchema = lazyToolJsonSchema(PluginManagerOutputSchema);

/** Thrown by the port for an unknown plugin or marketplace; the tool reports it as a failure. */
export class PluginManagerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PluginManagerError";
  }
}

/**
 * Implemented by the host that runs the agent with the same plugin functions Settings → Plugins
 * uses. `list`, `search` and `plan` read local state only; `apply` recomputes the plan and refuses
 * when its digest differs from the approved one.
 */
export interface PluginManagerPort {
  list(input: { workingDirectory: string }): Promise<{
    installed: z.infer<typeof PluginManagerInstalledSchema>[];
    marketplaces: z.infer<typeof PluginManagerMarketplaceSchema>[];
  }>;
  search(input: { workingDirectory: string; query: string }): Promise<z.infer<typeof PluginManagerSearchHitSchema>[]>;
  plan(input: {
    workingDirectory: string;
    action: PluginManagerChangeAction;
    plugin: string;
  }): Promise<PluginChangePlan>;
  apply(input: {
    workingDirectory: string;
    plan: PluginChangePlan;
    abortSignal?: AbortSignal;
  }): Promise<{
    status: "success" | "unchanged" | "failed" | "review-required";
    message: string;
    diagnostics: string[];
    plan?: PluginChangePlan;
  }>;
}
