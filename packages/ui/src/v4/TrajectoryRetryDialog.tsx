// "Retry from here…" (specs/trajectory-time-travel-row3408.md): one dialog per window. Nothing
// happens before Retry; the source task and its checkout stay as they are.
import { useEffect, useMemo, useRef, useState } from "react";
import { LoaderIcon } from "lucide-react";
import { ORVLET_AGENT_PROVIDER, type AgentSummary, type ModelSelection } from "@orvlet/shared";
import { completeNewModelSelection } from "@orvlet/provider";
import { customMainAgentProfileId, DEFAULT_MAIN_AGENT_PROFILE_ID } from "@orvlet/shared/agent-profiles";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Label } from "@/components/ui/label.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { reportWorktreeFolderTrust, reportWorktreeSetup } from "@/git-action-menu/worktreeEnvironmentFeedback.js";
import { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import { useOrvletAgentService } from "@/hooks/useOrvletAgentService.js";
import { useServices } from "@/hooks/useServices.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { requestStartSuggestedTask } from "@/lib/suggestedTaskStart.js";
import { logger } from "@/logger.js";
import { retryConversation, runTrajectoryRetry, trajectoryGitNote, TRAJECTORY_RETRY_NO_GIT } from "@/v4/trajectoryRetry.js";
import { addTrajectoryRetryListener, type TrajectoryRetryRequest } from "@/v4/trajectoryRetryEvents.js";

interface ProfileOption {
  profileId: string;
  profileName: string;
  label: string;
}

const SEPARATOR = "\u0000";

/** Main agent profiles a retry can use, each with its temperature. */
export function retryProfileOptions(agents: readonly AgentSummary[]): ProfileOption[] {
  const custom = new Map<string, ProfileOption>();
  for (const agent of agents) {
    if (agent.source !== "user" || !agent.enabled) continue;
    if (agent.scope !== "user" && agent.scope !== "workspace") continue;
    if (custom.has(agent.name) && agent.scope === "user") continue;
    const temperature = agent.generationDefaults?.temperature;
    custom.set(agent.name, {
      profileId: customMainAgentProfileId(agent.name),
      profileName: agent.name,
      label: `${agent.name} · ${temperature === undefined ? "model default temperature" : `temperature ${temperature}`}`,
    });
  }
  return [
    { profileId: DEFAULT_MAIN_AGENT_PROFILE_ID, profileName: "Default", label: "Default · model default temperature" },
    ...[...custom.values()].sort((left, right) => left.profileName.localeCompare(right.profileName)),
  ];
}

function TrajectoryRetryForm({
  request,
  onClose,
  onPendingChange,
}: {
  request: TrajectoryRetryRequest;
  onClose: () => void;
  onPendingChange: (pending: boolean) => void;
}) {
  const { gitService, fileService, modelSelectionService, subagentsService } = useServices();
  const agent = useOrvletAgentService(request.workspacePath, null, request.workspaceIdentity ?? null);
  const environmentService = useOptionalBaseWorkspaceServices()?.environmentService ?? null;
  const workspaceKey = request.workspaceIdentity?.trim() || request.workspacePath;
  const modelRead = useModelSelectionServiceView(modelSelectionService, true, "remote-waiting", { selection: null, workspaceKey });
  const point = request.points.find((candidate) => candidate.id === request.pointId)!;
  const [model, setModel] = useState("");
  const [profiles, setProfiles] = useState<ProfileOption[]>(() => retryProfileOptions([]));
  const [profileId, setProfileId] = useState(DEFAULT_MAIN_AGENT_PROFILE_ID);
  const [branchName, setBranchName] = useState(`${request.title || "task"} retry`);
  const [prompt, setPrompt] = useState("");
  const [pending, setPending] = useState(false);
  const submitting = useRef(false);
  const [preview, setPreview] = useState<string | null>(null);
  const [gitNote, setGitNote] = useState<{ exact: boolean; text: string } | null>(null);

  const models = useMemo(() => {
    if (modelRead.state.status !== "ready") return [];
    return modelRead.state.view.providers.flatMap((provider) =>
      provider.models.map((entry) => ({
        value: `${provider.providerId}${SEPARATOR}${entry.modelId}`,
        label: `${provider.providerName ?? provider.providerId} · ${entry.modelId}`,
      })),
    );
  }, [modelRead.state]);

  useEffect(() => {
    let cancelled = false;
    subagentsService
      .list({ workspacePath: request.workspacePath, provider: ORVLET_AGENT_PROVIDER, mode: "allRuntimeScopes" })
      .then((result) => !cancelled && setProfiles(retryProfileOptions(result.agents)))
      .catch(() => logger.warn("[trajectory-retry] Could not list profiles"));
    // The prompt of the turn the retry asks again.
    agent
      .readSessionMessages({ workspacePath: request.workspacePath, sessionId: request.sessionId })
      .then((messages) => !cancelled && setPrompt((current) => current || retryConversation(request.points, point, messages).prompt))
      .catch(() => logger.warn("[trajectory-retry] Could not read the task"));
    // Whether the files can be rebuilt exactly (a Git step checkpoint), said before Retry.
    agent
      .conversationCheckpointFileStateV4?.({ workspacePath: request.workspacePath, sessionId: request.sessionId, checkpointId: point.id })
      .then((state) => {
        if (cancelled || state.checkpointId !== point.id) return;
        setGitNote(trajectoryGitNote(state));
        setPreview(JSON.stringify([state.git, state.gitUnavailable]));
      })
      .catch(() => !cancelled && toast("Could not read this checkpoint.", { variant: "warning" }));
    return () => {
      cancelled = true;
    };
  }, [agent, point, request.points, request.sessionId, request.workspacePath, subagentsService]);

  const handleRetry = async () => {
    if (submitting.current || !preview) return;
    const [providerId, modelId] = model.split(SEPARATOR);
    if (!providerId || !modelId || modelRead.state.status !== "ready") return;
    // The model's default reasoning level completes the selection, as for any new task's model.
    const modelSelection: ModelSelection | undefined = completeNewModelSelection(modelRead.state.view, { providerId, modelId });
    if (!modelSelection) {
      toast("This model declares no reasoning level, so a task cannot start on it.", { variant: "warning" });
      return;
    }
    const profile = profiles.find((option) => option.profileId === profileId);
    submitting.current = true;
    setPending(true);
    onPendingChange(true);
    const outcome = await runTrajectoryRetry(
      {
        readFileState: async (checkpointId) => {
          if (!agent.conversationCheckpointFileStateV4) throw new Error("This workspace's agent cannot read checkpoint files.");
          const state = await agent.conversationCheckpointFileStateV4({ workspacePath: request.workspacePath, sessionId: request.sessionId, checkpointId });
          if (JSON.stringify([state.git, state.gitUnavailable]) !== preview) throw new Error("The checkpoint changed. Reopen Checkpoints and try again.");
          return state;
        },
        checkPoint: async () => {
          const tree = await agent.conversationCheckpointsV4?.({ workspacePath: request.workspacePath, sessionId: request.sessionId });
          return Boolean(tree && !tree.running && tree.items.some((item) => item.id === point.id && item.kind === point.kind));
        },
        readMessages: () => agent.readSessionMessages({ workspacePath: request.workspacePath, sessionId: request.sessionId }),
        createWorktree: (params) => gitService.createWorktree(params),
        reportCreated: (result) => {
          reportWorktreeFolderTrust(result);
          reportWorktreeSetup(result, environmentService);
        },
        readTextFile: (params) => fileService.readWorkspaceTextFile(params),
        writeTextFile: (params) => fileService.writeWorkspaceTextFile(params),
        deleteTextFile: async (params) =>
          fileService.deleteWorkspaceFile
            ? fileService.deleteWorkspaceFile(params)
            : { status: "refused", message: "Deleting files is not available here." },
        startTask: requestStartSuggestedTask,
        notify: (message, variant) => toast(message, variant ? { variant } : undefined),
      },
      { workspacePath: request.workspacePath, ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}), sessionId: request.sessionId },
      {
        title: request.title,
        points: request.points,
        point,
        branchName,
        prompt,
        modelSelection,
        ...(profile && profile.profileId !== DEFAULT_MAIN_AGENT_PROFILE_ID
          ? { agentProfile: { profileId: profile.profileId, profileName: profile.profileName } }
          : {}),
      },
    ).catch(() => {
      toast("The retry could not be completed. Check the worktree list before trying again.", { variant: "warning" });
      return "failed" as const;
    });
    submitting.current = false;
    setPending(false);
    onPendingChange(false);
    if (outcome === "started") onClose();
  };

  return (
    <DialogContent className="max-w-lg gap-4" data-testid="trajectory-retry-dialog">
      <DialogHeader>
        <DialogTitle>Retry from here</DialogTitle>
        <DialogDescription>
          Creates a separate checkout on a new branch with the files as they were at{" "}
          {point.kind === "turn" ? `turn ${point.turnIndex}` : `turn ${point.turnIndex}, step ${point.stepIndex}`} and starts a new
          task there. The selected model receives the retained conversation and your prompt. This task and its checkout stay as they are.
        </DialogDescription>
      </DialogHeader>
      {gitNote ? (
        <p className={gitNote.exact ? "text-ui-sm text-foreground-subtle" : "text-ui-sm text-warning"} data-testid="trajectory-retry-git-note" data-exact={gitNote.exact ? "true" : "false"}>
          {gitNote.exact ? gitNote.text : TRAJECTORY_RETRY_NO_GIT}
        </p>
      ) : null}
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          void handleRetry();
        }}
      >
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="trajectory-retry-model">Model</Label>
          <Select value={model} onValueChange={setModel}>
            <SelectTrigger id="trajectory-retry-model" className="w-full" data-testid="trajectory-retry-model">
              <SelectValue placeholder="Choose a model" />
            </SelectTrigger>
            <SelectContent data-testid="trajectory-retry-model-options">
              {models.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className="text-ui-sm text-foreground-subtle">Each quantization of a model is its own entry in this list.</p>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="trajectory-retry-profile">Generation profile</Label>
          <Select value={profileId} onValueChange={setProfileId}>
            <SelectTrigger id="trajectory-retry-profile" className="w-full" data-testid="trajectory-retry-profile">
              <SelectValue />
            </SelectTrigger>
            <SelectContent data-testid="trajectory-retry-profile-options">
              {profiles.map((option) => (
                <SelectItem key={option.profileId} value={option.profileId}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className="text-ui-sm text-foreground-subtle">The temperature comes from a saved agent profile. To use another value, save a profile with it.</p>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="trajectory-retry-branch">Branch name</Label>
          <Input id="trajectory-retry-branch" value={branchName} data-testid="trajectory-retry-branch" onChange={(event) => setBranchName(event.target.value)} />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="trajectory-retry-prompt">Prompt</Label>
          <Textarea id="trajectory-retry-prompt" rows={3} value={prompt} data-testid="trajectory-retry-prompt" onChange={(event) => setPrompt(event.target.value)} />
        </div>
        <DialogFooter>
          <Button type="button" variant="secondary" disabled={pending} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={pending || !preview || !model || !prompt.trim()} data-testid="trajectory-retry-confirm">
            {pending ? <LoaderIcon className="animate-spin" /> : null}
            Retry
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

export function TrajectoryRetryDialogHost() {
  const [request, setRequest] = useState<TrajectoryRetryRequest | null>(null);
  const [pending, setPending] = useState(false);
  useEffect(() => addTrajectoryRetryListener((next) => setRequest((current) => current ?? next)), []);
  return (
    <Dialog open={request !== null} onOpenChange={(open) => !open && !pending && setRequest(null)}>
      {request ? (
        <TrajectoryRetryForm
          key={`${request.workspacePath}\u0000${request.sessionId}\u0000${request.pointId}`}
          request={request}
          onClose={() => setRequest(null)}
          onPendingChange={setPending}
        />
      ) : null}
    </Dialog>
  );
}
