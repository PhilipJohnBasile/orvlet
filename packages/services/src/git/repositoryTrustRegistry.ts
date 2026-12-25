// The Host's repository trust decisions for user Git actions (specs/git-hardening.md). The Host
// registers its store once at startup; every GitCommandProvider asks it for `user-action` calls.
// Without a registered store (tests, a bare CLI), a repository that needs trust runs with its own
// programs off.
import type { GitRepositoryTrustResolver } from "@orvlet/shared/node/hardened-git";

let resolver: GitRepositoryTrustResolver | null = null;

export function setGitRepositoryTrustResolver(next: GitRepositoryTrustResolver | null): void {
  resolver = next;
}

export function currentGitRepositoryTrustResolver(): GitRepositoryTrustResolver | null {
  return resolver;
}
