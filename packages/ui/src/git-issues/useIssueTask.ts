import { useEffect, useRef, useState } from "react";
import type { GitIssueList, GitIssuePreview, GitIssueTarget, GitIssueRepository } from "@orvlet/services";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { requestStartSuggestedTask } from "@/lib/suggestedTaskStart.js";
import { reportWorktreeFolderTrust, reportWorktreeSetup } from "@/git-action-menu/worktreeEnvironmentFeedback.js";
import { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";
import { prepareIssueTask, type IssueTaskReady } from "./issueTask.js";

import { captureIssueEvidence, type CapturedIssueEvidence } from "./productIssueEvidence.js";

export function useIssueTask(target: { workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string }) {
  const resolution = useWorkspaceServicesResolution(target.workspacePath, target.remoteSessionId, target.workspaceIdentity);
  const remoteTarget = useRemoteWorkspaceSessionStore((state) =>
    resolution.remoteSessionId ? state.sessionsById[resolution.remoteSessionId]?.target : undefined);
  const [forge, setForge] = useState<"github" | "gitlab">("github");
  const [remoteName, setRemoteName] = useState("origin");
  const [repository, setRepository] = useState<GitIssueRepository | null>(null);
  const [list, setList] = useState<GitIssueList | null>(null);
  const [preview, setPreview] = useState<GitIssuePreview | null>(null);
  const [evidence, setEvidence] = useState<CapturedIssueEvidence | null>(null);
  const [selectedEvidence, setSelectedEvidence] = useState<number[]>([]);
  const [investigation, setInvestigation] = useState(false);
  const [branchSlug, setBranchSlug] = useState("");
  const [baseRef, setBaseRef] = useState("HEAD");
  const [instruction, setInstruction] = useState("Implement the selected issue and explain the changes.");
  const [ready, setReady] = useState<IssueTaskReady | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [requested, setRequested] = useState(false);
  const generation = useRef(0);
  const busy = useRef(false);
  const launchAccepted = useRef(false);
  useEffect(() => {
    generation.current += 1; setRepository(null); setList(null); setPreview(null); setEvidence(null); setSelectedEvidence([]); setInvestigation(false);
    return () => { generation.current += 1; };
  }, [resolution.services, resolution.remoteSessionId, remoteTarget]);
  const request: GitIssueTarget = { workspacePath: target.workspacePath,
    ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}), forge, remoteName };
  function resetSelection() { generation.current += 1; setRepository(null); setList(null); setPreview(null); setEvidence(null); setSelectedEvidence([]); setInvestigation(false); setError(null); }
  async function read<T>(operation: () => Promise<T>, accept: (value: T) => void) {
    if (busy.current || !resolution.rpcReady) return;
    const current = ++generation.current;
    busy.current = true; setPending(true); setError(null);
    try { const value = await operation(); if (generation.current === current) accept(value); }
    catch (failure) { if (generation.current === current) setError(getErrorMessage(failure)); }
    finally { busy.current = false; if (generation.current === current) setPending(false); }
  }
  function launch(value: IssueTaskReady) {
    if (launchAccepted.current) return;
    if (requestStartSuggestedTask(value.launch)) { launchAccepted.current = true; setRequested(true); setError(null); }
    else setError(`The worktree is kept at ${value.created.worktreePath}. Task opening was not accepted; retry opening it below.`);
  }
  async function create() {
    if (busy.current || !preview || !list || !resolution.rpcReady) return;
    if (ready) { launch(ready); return; }
    if (investigation && !evidence) { setError("Captured evidence is unavailable. Select the issue again."); return; }
    const current = ++generation.current;
    busy.current = true; setPending(true); setError(null);
    try {
      const value = await prepareIssueTask(resolution.services.gitService, {
        request: { ...request, repository: list.repository, number: preview.number }, preview,
        branchSlug, baseRef, instruction,
        ...(investigation && evidence ? { investigation: { capture: evidence, selected: selectedEvidence } } : {}), isRemoteTarget: resolution.isRemoteTarget,
        remoteSessionId: resolution.remoteSessionId ?? undefined, remoteTarget,
      }, () => generation.current === current);
      if (generation.current !== current) return;
      setReady(value);
      reportWorktreeFolderTrust(value.created);
      reportWorktreeSetup(value.created, resolution.services.environmentService);
      launch(value);
    } catch (failure) { if (generation.current === current) setError(getErrorMessage(failure)); }
    finally { busy.current = false; if (generation.current === current) setPending(false); }
  }
  return { evidence, selectedEvidence, investigation, setSelectedEvidence, setInvestigation, forge, remoteName, repository, list, preview, branchSlug, baseRef, instruction, ready, pending, error, requested,
    rpcReady: resolution.rpcReady, isRemote: resolution.isRemoteTarget || Boolean(target.workspaceIdentity?.trim()),
    setForge(value: "github" | "gitlab") { resetSelection(); setForge(value); },
    setRemoteName(value: string) { resetSelection(); setRemoteName(value); },
    setBranchSlug, setBaseRef, setInstruction,
    readRepository() { return read(() => resolution.services.gitService.getIssueRepository(request), setRepository); },
    load(page = 1) { if (!repository) return; setPreview(null); setEvidence(null); setSelectedEvidence([]); setInvestigation(false); return read(() => resolution.services.gitService.listIssues({ ...request, repository, page }), setList); },
    select(number: number) {
      if (!list) return;
      setPreview(null); setEvidence(null); setSelectedEvidence([]); setInvestigation(false);
      return read(() => resolution.services.gitService.previewIssue({ ...request, repository: list.repository, number }), (value) => {
        setPreview(value); setEvidence(captureIssueEvidence(value, new Date().toISOString())); setBranchSlug(`issue-${value.number}`);
      });
    },
    create,
  };
}
