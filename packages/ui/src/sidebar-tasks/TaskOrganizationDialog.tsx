/**
 * Organize tasks… (specs/project-classification.md): a model the user chooses proposes collections
 * for unfiled tasks and a description for each collection; nothing changes until Apply.
 */
import { useEffect, useMemo, useState } from "react";
import { Loader2Icon } from "lucide-react";
import { formatModelDisplayName, isRemoteWorkspaceIdentity } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { useModelSelectionView } from "@/hooks/useModelSelectionView.js";
import { useServices } from "@/hooks/useServices.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import {
  ORGANIZATION_MAX_OUTPUT_TOKENS,
  ORGANIZATION_QUERY_SOURCE,
  ORGANIZATION_TIMEOUT_MS,
  SCHEDULED_COLLECTION_ID,
  applyOrganizationPlan,
  buildOrganizationRequest,
  parseOrganizationAnswer,
  type OrganizationPlan,
  type OrganizationRequest,
} from "@/sidebar-tasks/taskOrganization.js";
import { bumpTaskListMembershipVersion } from "@/v4/taskListMembershipVersion.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

type Scope = { workspacePath: string; workspaceIdentity?: string };

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function TaskOrganizationDialog({
  open,
  onOpenChange,
  workspaceScopes,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceScopes: Scope[];
}) {
  const { orvletAgentService } = useServices();
  const taskService = useBaseWorkspaceServices().orvletTaskService;
  const localScope = workspaceScopes.find((scope) => !scope.workspaceIdentity || (scope.workspaceIdentity === scope.workspacePath && !isRemoteWorkspaceIdentity(scope.workspaceIdentity)));
  const modelRead = useModelSelectionView(localScope?.workspacePath ?? "");
  const models = useMemo(() => {
    if (modelRead.state.status !== "ready") return [];
    return modelRead.state.view.providers.flatMap((provider) =>
      provider.models.map((model) => ({
        id: `${provider.providerId}/${model.modelId}`,
        providerId: provider.providerId,
        modelId: model.modelId,
        label: `${provider.providerName ?? provider.providerId} · ${formatModelDisplayName(model.modelId)}`,
        level: model.config.optionSpecs?.reasoningLevel?.values?.[0],
      })),
    );
  }, [modelRead.state]);
  const [modelId, setModelId] = useState("");
  const [request, setRequest] = useState<OrganizationRequest | null>(null);
  const [plan, setPlan] = useState<OrganizationPlan | null>(null);
  const [busy, setBusy] = useState<"loading" | "suggesting" | "applying" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checkedTasks, setCheckedTasks] = useState<Set<string>>(new Set());
  const [checkedDescriptions, setCheckedDescriptions] = useState<Set<string>>(new Set());
  const [edits, setEdits] = useState<Map<string, string>>(new Map());

  useEffect(() => {
    if (!open) return;
    let disposed = false;
    setPlan(null);
    setError(null);
    setBusy("loading");
    void Promise.all([
      taskService.listTaskList({ kind: "active", workspaceScopes, sortBy: "updated", limit: 500 }),
      taskService.listGroupedTaskViewStructure({ workspaceScopes }),
    ])
      .then(([list, structure]) => {
        if (disposed) return;
        const filed = new Set(structure.members.map((member) => `${member.workspaceKey}\u0000${member.taskId}`));
        const unfiled = list.items
          .filter((task) => !task.cronAutomationId && !task.parentTaskId)
          .filter((task) => !filed.has(`${task.workspaceIdentity?.trim() || task.workspacePath}\u0000${task.taskId}`))
          .map((task) => ({
            taskId: task.taskId,
            title: task.title || "Untitled task",
            workspacePath: task.workspacePath,
            ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
          }));
        const collections = structure.groups
          .filter((group) => group.id !== SCHEDULED_COLLECTION_ID)
          .map((group) => ({ id: group.id, title: group.title, ...(group.description ? { description: group.description } : {}) }));
        setRequest(buildOrganizationRequest(unfiled, collections));
      })
      .catch((cause: unknown) => !disposed && setError(describe(cause)))
      .finally(() => !disposed && setBusy(null));
    return () => {
      disposed = true;
    };
  }, [open, taskService, workspaceScopes]);

  const chosen = models.find((model) => model.id === (modelId || models[0]?.id));

  const suggest = async () => {
    if (!request || !chosen || !localScope) return;
    setBusy("suggesting");
    setError(null);
    try {
      const result = await orvletAgentService.generateWorkspaceText({
        workspacePath: localScope.workspacePath,
        ...(localScope.workspaceIdentity ? { workspaceIdentity: localScope.workspaceIdentity } : {}),
        selection: { providerId: chosen.providerId, modelId: chosen.modelId, ...(chosen.level ? { options: { reasoningLevel: chosen.level } } : {}) },
        messages: request.messages,
        querySource: ORGANIZATION_QUERY_SOURCE,
        maxOutputTokens: ORGANIZATION_MAX_OUTPUT_TOKENS,
        requestTimeoutMs: ORGANIZATION_TIMEOUT_MS,
      });
      const parsed = parseOrganizationAnswer(result.text, request);
      if (!parsed.ok) {
        setError(parsed.error);
        return;
      }
      setPlan(parsed.plan);
      setCheckedTasks(new Set(parsed.plan.assignments.map((entry) => entry.taskId)));
      setCheckedDescriptions(new Set(parsed.plan.descriptions.map((entry) => entry.collection)));
      setEdits(new Map());
    } catch (cause) {
      setError(describe(cause));
    } finally {
      setBusy(null);
    }
  };

  const apply = async () => {
    if (!plan) return;
    setBusy("applying");
    try {
      const outcome = await applyOrganizationPlan(plan, { assignments: checkedTasks, descriptions: checkedDescriptions }, edits, {
        createTaskGroup: (params) => taskService.createTaskGroup(params),
        setTaskCollection: (params) => taskService.setTaskCollection(params),
        setTaskGroupDescription: (params) => taskService.setTaskGroupDescription({ ...params, workspaceScopes }),
      });
      bumpTaskListMembershipVersion();
      toast(`Filed ${outcome.moved} tasks, created ${outcome.created} collections, saved ${outcome.described} descriptions`);
      onOpenChange(false);
    } catch (cause) {
      setError(describe(cause));
    } finally {
      setBusy(null);
    }
  };

  const toggle = (set: Set<string>, key: string, on: boolean) => {
    const next = new Set(set);
    if (on) next.add(key);
    else next.delete(key);
    return next;
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (busy === "applying" ? undefined : onOpenChange(next))}>
      <DialogContent className="max-h-[85vh] max-w-3xl overflow-auto" data-task-organization="">
        <DialogHeader>
          <DialogTitle>Organize tasks</DialogTitle>
          <DialogDescription>
            A model you choose proposes collections for tasks that are in none, and a description for each collection. Nothing
            changes until you apply it.
          </DialogDescription>
        </DialogHeader>
        {!localScope ? <p className="text-ui-sm text-foreground-subtle">Open a local project first; its agent sends the request.</p> : null}
        {busy === "loading" ? <p className="text-ui-sm text-foreground-subtle">Reading your tasks…</p> : null}
        {request && !plan ? (
          <div className="space-y-2 text-ui-sm">
            <label className="flex items-center gap-2 text-foreground-subtle">
              Model
              <Select value={chosen?.id ?? ""} onValueChange={(nextValue) => setModelId(nextValue)}>
<SelectTrigger size="sm" className="h-7 text-ui-sm">
<SelectValue />
</SelectTrigger>
<SelectContent>
                {models.map((model) => (
                  <SelectItem value={model.id} key={model.id}>
                    {model.label}
                  </SelectItem>
                ))}
              </SelectContent>
</Select>
            </label>
            <p className="text-foreground-subtle">
              What is sent: the titles and folder names of {request.tasks.length} unfiled tasks and the names and descriptions of{" "}
              {request.collections.length} collections. No message text or file content.
            </p>
            <details>
              <summary className="cursor-default text-foreground-subtle">Show exactly what is sent</summary>
              <pre className="max-h-60 overflow-auto rounded-md border border-border p-2 font-mono text-ui-xs">{request.messages[1]!.content}</pre>
            </details>
          </div>
        ) : null}
        {plan ? (
          <div className="space-y-3 text-ui-sm" data-task-organization-plan="">
            <div className="font-medium text-foreground">Proposed filing</div>
            {plan.assignments.length === 0 ? <p className="text-foreground-subtle">The model proposed no changes.</p> : null}
            <ul className="divide-y divide-border">
              {plan.assignments.map((entry) => (
                <li key={entry.taskId} className="flex items-center gap-2 py-1">
                  <Checkbox
                    aria-label={`File ${entry.title}`}
                    checked={checkedTasks.has(entry.taskId)}
                    onCheckedChange={(on) => setCheckedTasks((current) => toggle(current, entry.taskId, on === true))}
                  />
                  <span className="min-w-0 flex-1 truncate text-foreground">{entry.title}</span>
                  <span className="shrink-0 text-foreground-subtle">{entry.folder}</span>
                  <span className="w-48 shrink-0 truncate text-right text-foreground">
                    → {entry.collection}
                    {entry.groupId === null ? <span className="text-foreground-subtle"> (new)</span> : null}
                  </span>
                </li>
              ))}
            </ul>
            {plan.descriptions.length > 0 ? <div className="font-medium text-foreground">Descriptions</div> : null}
            {plan.descriptions.map((entry) => (
              <div key={entry.collection} className="flex items-center gap-2">
                <Checkbox
                  aria-label={`Save the description of ${entry.collection}`}
                  checked={checkedDescriptions.has(entry.collection)}
                  onCheckedChange={(on) => setCheckedDescriptions((current) => toggle(current, entry.collection, on === true))}
                />
                <span className="w-40 shrink-0 truncate text-foreground">{entry.collection}</span>
                <Input
                  className="h-7 flex-1"
                  maxLength={200}
                  value={edits.get(entry.collection) ?? entry.description}
                  onChange={(event) => setEdits((current) => new Map(current).set(entry.collection, event.target.value))}
                />
              </div>
            ))}
          </div>
        ) : null}
        {error ? <p className="text-ui-sm text-destructive" role="alert">{error}</p> : null}
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy === "applying"}>
            Cancel
          </Button>
          {plan ? (
            <Button onClick={() => void apply()} disabled={busy !== null} data-task-organization-apply="">
              {busy === "applying" ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}
              Apply
            </Button>
          ) : (
            <Button onClick={() => void suggest()} disabled={busy !== null || !request || !chosen || !localScope || request.tasks.length === 0} data-task-organization-suggest="">
              {busy === "suggesting" ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}
              Suggest
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
