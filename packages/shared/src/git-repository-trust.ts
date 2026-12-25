// Repository trust for user Git actions (specs/git-hardening.md, "user-action and repository
// trust"). Browser-safe types shared by the Host, the renderer and the prompt.
import { z } from "zod";

/** Error code of a user Git action that waits for the user's trust decision. */
export const GIT_REPOSITORY_TRUST_REQUIRED_CODE = "GIT_REPOSITORY_TRUST_REQUIRED";

export type GitRepositoryTrustDecisionValue = "trusted" | "declined";

export type GitRepositoryTrustItemView =
  | { kind: "config"; scope: string; key: string; value: string | null; origin: string }
  | { kind: "hook"; name: string; path: string; sha256: string }
  | { kind: "file"; path: string; sha256: string };

export interface GitRepositoryTrustRequest {
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface GitRepositoryTrustView extends GitRepositoryTrustRequest {
  /** What a user action would run; empty when the repository names no program of its own. */
  items: GitRepositoryTrustItemView[];
  digest: string;
  /** The stored decision for this digest; null when there is none or the repository changed. */
  decision: GitRepositoryTrustDecisionValue | null;
}

export interface GitRepositoryTrustDecisionRequest extends GitRepositoryTrustRequest {
  digest: string;
  decision: GitRepositoryTrustDecisionValue;
}

/** Data carried by a `GIT_REPOSITORY_TRUST_REQUIRED` rejection. */
export interface GitRepositoryTrustRequiredData extends GitRepositoryTrustRequest {
  digest: string;
  items: GitRepositoryTrustItemView[];
}

/** The store key: `workspaceIdentity?.trim() || workspacePath`. */
export function gitRepositoryTrustKey(target: GitRepositoryTrustRequest): string {
  return target.workspaceIdentity?.trim() || target.workspacePath;
}

const itemSchema = z.union([
  z.object({ kind: z.literal("config"), scope: z.string(), key: z.string(), value: z.string().nullable(), origin: z.string() }),
  z.object({ kind: z.literal("hook"), name: z.string(), path: z.string(), sha256: z.string() }),
  z.object({ kind: z.literal("file"), path: z.string(), sha256: z.string() }),
]);

export const gitRepositoryTrustRequiredDataSchema = z.object({
  workspacePath: z.string().min(1),
  workspaceIdentity: z.string().optional(),
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
  items: z.array(itemSchema).min(1),
});

/** Reads the trust data of a rejected Git call; null when the error is anything else. */
export function gitRepositoryTrustRequiredData(error: unknown): GitRepositoryTrustRequiredData | null {
  if (!error || typeof error !== "object") return null;
  const record = error as { code?: unknown; data?: unknown };
  if (record.code !== GIT_REPOSITORY_TRUST_REQUIRED_CODE) return null;
  const parsed = gitRepositoryTrustRequiredDataSchema.safeParse(record.data);
  return parsed.success ? parsed.data : null;
}
