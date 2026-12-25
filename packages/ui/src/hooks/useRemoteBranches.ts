// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Remote branches of the branch picker (specs/branch-picker-remotes.md): the list comes from local refs; Fetch is the
// user's explicit action, and a failure keeps the cached list.
import { useCallback, useState } from "react";
import type { GitFetchRemotesResult, GitRemoteBranchListResult } from "@orvlet/shared";
import type { IGitService } from "@orvlet/services";
import { getErrorMessage } from "@/lib/errorMessage.js";

export function useRemoteBranches(gitService: IGitService, workspacePath: string, workspaceIdentity?: string) {
  const [remoteBranches, setRemoteBranches] = useState<GitRemoteBranchListResult | null>(null);
  const [fetchState, setFetchState] = useState<{ pending: boolean; result: GitFetchRemotesResult | null }>({ pending: false, result: null });
  const fetchRemotes = useCallback(async () => {
    setFetchState({ pending: true, result: null });
    try {
      const result = await gitService.fetchRemoteBranches({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) });
      setFetchState({ pending: false, result });
      setRemoteBranches((current) => current);
      const next = await gitService.getRemoteBranches({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) }).catch(() => null);
      if (next) setRemoteBranches(next);
    } catch (error: unknown) {
      setFetchState({ pending: false, result: { status: "failed", message: getErrorMessage(error) } });
    }
  }, [gitService, workspaceIdentity, workspacePath]);
  return { remoteBranches, setRemoteBranches, fetchState, setFetchState, fetchRemotes };
}
