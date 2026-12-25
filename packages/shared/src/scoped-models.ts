/**
 * Folder models and model cycling (specs/scoped-models.md): pure resolution shared by the composer,
 * Settings and tests. Folder rules are keyed by the workspace key
 * (`workspaceIdentity?.trim() || workspacePath`) and nothing else, so a remote workspace and a local
 * folder with the same path never share rules.
 */
import { z } from "zod";
import { globToRegExp, validateFileChangedGlob } from "./automation-event-trigger.js";
import { modelSelectionSchema, type ModelSelection } from "./model-selection.js";

export const PATH_MODEL_SCOPE_MAX_RULES = 32;
export const MODEL_CYCLE_LIST_MAX = 9;

export const pathModelScopeRuleSchema = z
  .object({
    id: z.string().min(1).max(64),
    glob: z.string().min(1).max(200),
    modelSelection: modelSelectionSchema.optional(),
    profileId: z.string().min(1).max(80).optional(),
    profileName: z.string().min(1).max(64).optional(),
  })
  .strict()
  .refine((rule) => rule.modelSelection !== undefined || rule.profileId !== undefined, {
    message: "A folder rule sets a model or a profile.",
  })
  .refine((rule) => validateFileChangedGlob(rule.glob) === null, {
    message: "The folder pattern is not valid.",
  });
export type PathModelScopeRule = z.infer<typeof pathModelScopeRuleSchema>;

const pathModelScopeEntrySchema = z.object({
  rules: z.array(pathModelScopeRuleSchema).max(PATH_MODEL_SCOPE_MAX_RULES),
});

/** Drops unreadable rules and entries instead of rejecting the whole value. */
function sanitizePathModelScopes(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, { rules: unknown[] }> = {};
  for (const [workspaceKey, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!workspaceKey.trim()) continue;
    const rules = (entry as { rules?: unknown } | null)?.rules;
    if (!Array.isArray(rules)) continue;
    const valid = rules
      .filter((rule) => pathModelScopeRuleSchema.safeParse(rule).success)
      .slice(0, PATH_MODEL_SCOPE_MAX_RULES);
    if (valid.length > 0) result[workspaceKey] = { rules: valid };
  }
  return result;
}

export const pathModelScopesSchema = z.preprocess(
  sanitizePathModelScopes,
  z.record(z.string(), pathModelScopeEntrySchema),
);
export type PathModelScopes = z.infer<typeof pathModelScopesSchema>;

export const modelCycleListSchema = z.preprocess(
  (value) =>
    Array.isArray(value)
      ? value.filter((entry) => modelSelectionSchema.safeParse(entry).success).slice(0, MODEL_CYCLE_LIST_MAX)
      : [],
  z.array(modelSelectionSchema).max(MODEL_CYCLE_LIST_MAX),
);

/** A workspace-relative path as mentioned (`./docs/`, `docs\\a.md`) in the form the rules match. */
export function normalizeScopeTargetPath(path: string): string | null {
  const normalized = path
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/u, "")
    .replace(/\/+$/u, "");
  if (!normalized || normalized.startsWith("/") || normalized.split("/").includes("..")) return null;
  return normalized;
}

/** `docs/**` also matches the folder `docs` itself. */
export function matchesPathModelScope(glob: string, path: string): boolean {
  const trimmed = glob.trim().replace(/\\/g, "/").replace(/^\.\//u, "");
  if (globToRegExp(trimmed).test(path)) return true;
  return trimmed.endsWith("/**") && trimmed.slice(0, -3) === path;
}

/**
 * The first rule, in the user's order, that matches every targeted path of the workspace with this
 * key; undefined when there are no targets, no rule matches them all, or the key has no rules.
 */
export function resolvePathModelScope(
  scopes: PathModelScopes | undefined,
  workspaceKey: string,
  targets: readonly string[],
): PathModelScopeRule | undefined {
  const rules = scopes?.[workspaceKey]?.rules;
  if (!rules || rules.length === 0) return undefined;
  const paths = targets.flatMap((target) => {
    const normalized = normalizeScopeTargetPath(target);
    return normalized ? [normalized] : [];
  });
  if (paths.length === 0) return undefined;
  return rules.find((rule) => paths.every((path) => matchesPathModelScope(rule.glob, path)));
}

/** The workspace key used by folder rules; a path alone is not a remote workspace identity. */
export function pathModelScopeWorkspaceKey(workspace: {
  workspacePath: string;
  workspaceIdentity?: string;
}): string {
  return workspace.workspaceIdentity?.trim() || workspace.workspacePath;
}

// ── Model cycling ─────────────────────────────────────────────────────────────

function sameModel(left: ModelSelection, right: ModelSelection): boolean {
  return left.providerId === right.providerId && left.modelId === right.modelId;
}

/**
 * The next (or previous) entry of the cycle list after the current model. Unusable entries are
 * skipped. The current model is matched by provider, model and reasoning level, then by provider
 * and model; a model outside the list goes to the first entry (backward: the last).
 */
export function resolveNextCycledModel(input: {
  readonly list: readonly ModelSelection[];
  readonly current: ModelSelection | null | undefined;
  readonly direction: "forward" | "backward";
  readonly isUsable: (selection: ModelSelection) => boolean;
}): { selection: ModelSelection; position: number; count: number } | undefined {
  const usable = input.list.filter((entry) => input.isUsable(entry));
  if (usable.length === 0) return undefined;
  const current = input.current;
  let index = -1;
  if (current) {
    index = usable.findIndex(
      (entry) =>
        sameModel(entry, current) &&
        (entry.options?.reasoningLevel ?? null) === (current.options?.reasoningLevel ?? null),
    );
    if (index < 0) index = usable.findIndex((entry) => sameModel(entry, current));
  }
  const step = input.direction === "forward" ? 1 : -1;
  const next =
    index < 0
      ? input.direction === "forward"
        ? 0
        : usable.length - 1
      : (index + step + usable.length) % usable.length;
  return { selection: usable[next]!, position: next + 1, count: usable.length };
}
