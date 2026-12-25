// The workspace of the Git service request being handled (specs/git-hardening.md, "Decision"). Every
// Git service method runs inside it, so every Git call the request makes, however deep, carries the
// request's workspace identity to the repository trust decision without threading it by hand.
import { AsyncLocalStorage } from "node:async_hooks";
import type { GitRepositoryTrustTarget } from "@orvlet/shared/node/hardened-git";

const storage = new AsyncLocalStorage<Partial<GitRepositoryTrustTarget>>();

function workspaceOf(params: unknown): Partial<GitRepositoryTrustTarget> {
  if (!params || typeof params !== "object") return {};
  const record = params as { workspacePath?: unknown; workspaceIdentity?: unknown };
  return {
    ...(typeof record.workspacePath === "string" && record.workspacePath ? { workspacePath: record.workspacePath } : {}),
    ...(typeof record.workspaceIdentity === "string" && record.workspaceIdentity.trim() ? { workspaceIdentity: record.workspaceIdentity.trim() } : {}),
  };
}

/** The workspace of the request this Git call belongs to, if any. */
export function currentGitWorkspace(): Partial<GitRepositoryTrustTarget> | undefined {
  return storage.getStore();
}

/** Runs every method of a Git service inside the workspace its first argument names. */
export function withGitWorkspaceContext<T extends object>(service: T): T {
  const wrapped: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(service)) {
    wrapped[name] =
      typeof value === "function"
        ? (...args: unknown[]) => storage.run(workspaceOf(args[0]), () => (value as (...inner: unknown[]) => unknown).apply(service, args))
        : value;
  }
  return wrapped as T;
}
