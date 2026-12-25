// Settings → Skills → Skill curator (specs/skill-curator.md): local usage counts, duplicates,
// overlapping and unused skills, and turning a finished task into a skill through the existing
// requested review. Nothing is disabled or saved without a button press; nothing uses the network.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { OrvletTaskMeta, SkillSummary } from "@orvlet/shared";
import { analyzeSkills, type CuratorSkill, type SkillUsageFile } from "@orvlet/shared/skill-curator";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { requestSkillReviewForTask } from "@/sidebar-tasks/useTaskLifecycleActions.js";

function location(skill: SkillSummary): string {
  if (skill.scope === "plugin") return skill.pluginName ? `plugin ${skill.pluginName}` : "plugin";
  if (skill.scope === "workspace") return "project";
  return skill.scope;
}

function formatTokens(tokens: number): string {
  return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens);
}

function dateText(ms: number | undefined): string {
  return ms === undefined ? "Never" : new Date(ms).toLocaleDateString("en-US", { dateStyle: "medium" });
}

export function SkillCuratorCard({
  workspacePath,
  workspaceIdentity,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
}) {
  const { intl } = useOrvletIntl();
  const services = useOptionalServices();
  const [skills, setSkills] = useState<SkillSummary[] | null>(null);
  const [usage, setUsage] = useState<SkillUsageFile | null>(null);
  const [tasks, setTasks] = useState<OrvletTaskMeta[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [bulkNotice, setBulkNotice] = useState<string | null>(null);
  const local = Boolean(workspacePath) && (!workspaceIdentity?.trim() || workspaceIdentity.trim() === workspacePath);
  const target = useMemo(
    () => ({ workspacePath: workspacePath ?? "", ...(workspaceIdentity ? { workspaceIdentity } : {}) }),
    [workspaceIdentity, workspacePath],
  );

  const load = useCallback(() => {
    if (!services?.skillsService || !services.agentCustomizationService || !target.workspacePath) return;
    Promise.all([services.skillsService.list(target), services.agentCustomizationService.getSkillUsage()]).then(
      ([list, record]) => {
        setSkills(list.skills);
        setUsage(record);
        setError(null);
      },
      (cause: unknown) => setError(getErrorMessage(cause)),
    );
    if (local) {
      services.orvletTaskService
        .listTasks(target)
        .then((list) =>
          setTasks(
            list
              .filter((task) => task.status === "completed")
              .toSorted((left, right) => right.updatedAt - left.updatedAt)
              .slice(0, 5),
          ),
        )
        .catch(() => setTasks([]));
    }
  }, [local, services, target]);
  useEffect(load, [load]);

  const report = useMemo(() => {
    if (!skills || !usage) return null;
    // Usage is keyed by the SKILL.md path the agent loaded; a linked skill may be recorded by either path.
    const curatorSkills: CuratorSkill[] = skills.map((skill) => ({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      path: usage.skills[skill.path] || !skill.sourcePath ? skill.path : skill.sourcePath,
      location: location(skill),
      enabled: skill.enabled,
      body: skill.body,
    }));
    return analyzeSkills(curatorSkills, usage, Date.now());
  }, [skills, usage]);

  const disable = async (skillId: string) => {
    const skill = skills?.find((candidate) => candidate.id === skillId);
    if (!services?.skillsService || !skill) return;
    try {
      await services.skillsService.setEnabled({
        ...target,
        ...(skill.scope === "workspace" || skill.scope === "user" || skill.scope === "plugin" ? { scope: skill.scope } : {}),
        skillId,
        enabled: false,
      });
      toast(`${skill.name} is disabled.`);
      load();
    } catch (cause) {
      toast(`Could not disable ${skill.name}: ${getErrorMessage(cause)}`, { variant: "warning" });
    }
  };

  const disableUnused = async () => {
    if (!report || !services?.skillsService) return;
    let disabled = 0;
    const failed: string[] = [];
    for (const { skill: unusedSkill } of report.unused) {
      const skill = skills?.find((candidate) => candidate.id === unusedSkill.id);
      if (!skill) continue;
      try {
        await services.skillsService.setEnabled({
          ...target,
          ...(skill.scope === "workspace" || skill.scope === "user" || skill.scope === "plugin" ? { scope: skill.scope } : {}),
          skillId: skill.id,
          enabled: false,
        });
        disabled += 1;
      } catch {
        failed.push(skill.name);
      }
    }
    setBulkNotice(
      failed.length === 0
        ? `Disabled ${disabled} unused ${disabled === 1 ? "skill" : "skills"}.`
        : `Disabled ${disabled}; could not disable ${failed.join(", ")}.`,
    );
    load();
  };

  if (!workspacePath) return null;
  const suggestionService = local ? (services?.skillSuggestionService ?? null) : null;
  return (
    <SettingsSubsection
      title="Skill curator"
      description="How often each skill was used on this Mac, and skills that duplicate or overlap each other or are not used. Counts stay on this Mac."
    >
      <div className="space-y-4 p-4 text-ui-sm" data-testid="skill-curator">
        {error ? <p className="text-warning">The skill list could not be read: {error}</p> : null}
        {!report ? <p className="text-muted-foreground">Loading…</p> : null}
        {report ? (
          <>
            <p className="text-muted-foreground">
              {Object.keys(usage?.skills ?? {}).length === 0
                ? "No skill uses recorded yet."
                : `Counted since ${dateText(report.since)} (approximate).`}
            </p>
            <p data-testid="skill-curator-cost">
              {`${report.skills.filter((skill) => skill.enabled).length} enabled skills add about ${formatTokens(report.cost.enabledListingTokens)} tokens to every task`}
              {report.unused.length > 0
                ? `; ${report.unused.length} ${report.unused.length === 1 ? "is" : "are"} unused (about ${formatTokens(report.cost.unusedListingTokens)} tokens). `
                : ". "}
              Estimates, at about four characters a token.
            </p>
            {bulkNotice ? <p data-testid="skill-curator-bulk-notice">{bulkNotice}</p> : null}
            {report.unused.length > 0 ? (
              <Button variant="outline" size="sm" data-testid="skill-curator-disable-unused" onClick={() => void disableUnused()}>
                {`Disable ${report.unused.length} unused ${report.unused.length === 1 ? "skill" : "skills"}`}
              </Button>
            ) : null}
            <details className="group" data-testid="skill-curator-usage">
              <summary className="cursor-pointer text-ui-base font-medium text-foreground">
                Uses per skill ({report.skills.length})
              </summary>
              <table className="mt-2 w-full table-fixed text-left" data-testid="skill-curator-table">
                <thead className="text-muted-foreground">
                  <tr>
                    <th className="py-1 font-medium">Skill</th>
                    <th className="py-1 font-medium">Location</th>
                    <th className="py-1 font-medium">Uses</th>
                    <th className="py-1 font-medium">Last 30 days</th>
                    <th className="py-1 font-medium">Context cost</th>
                    <th className="py-1 font-medium">Last used</th>
                  </tr>
                </thead>
                <tbody>
                  {report.skills
                    .toSorted((left, right) => right.uses - left.uses || left.name.localeCompare(right.name))
                    .map((skill) => (
                      <tr key={skill.id} className={skill.enabled ? "" : "text-muted-foreground"}>
                        <td className="truncate py-1 pr-3" title={skill.name}>{skill.name}{skill.enabled ? "" : " (disabled)"}</td>
                        <td className="truncate py-1 pr-3" title={skill.location}>{skill.location}</td>
                        <td className="py-1">{skill.uses}</td>
                        <td className="py-1">{skill.recentUses}</td>
                        <td className="py-1" title="Name and description in every task; full text when loaded">
                          {`${formatTokens(skill.listingTokens)} always, ${formatTokens(skill.loadTokens)} when loaded`}
                        </td>
                        <td className="py-1">{dateText(skill.lastUsedAt)}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </details>
            {report.duplicates.length > 0 ? (
              <div>
                <h4 className="font-medium">Duplicates</h4>
                {report.duplicates.map((group) => (
                  <div key={group.name} className="mt-1 flex flex-wrap items-center gap-2">
                    <span>
                      {group.name}: {group.skills.map((skill) => skill.location).join(", ")}. Keep one.
                    </span>
                    {group.skills
                      .filter((skill) => skill.enabled)
                      .map((skill) => (
                        <Button key={skill.id} variant="outline" size="sm" onClick={() => void disable(skill.id)}>
                          Disable the {skill.location} copy
                        </Button>
                      ))}
                  </div>
                ))}
              </div>
            ) : null}
            {report.overlaps.length > 0 ? (
              <div>
                <h4 className="font-medium">May overlap</h4>
                <ul className="mt-1 list-disc pl-5">
                  {report.overlaps.map((pair) => (
                    <li key={`${pair.left.id}|${pair.right.id}`}>
                      {pair.left.name} and {pair.right.name} ({Math.round(pair.similarity * 100)}% similar descriptions)
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {report.unused.length > 0 ? (
              <div>
                <h4 className="font-medium">Not used recently</h4>
                {report.unused.map(({ skill, reason }) => (
                  <div key={skill.id} className="mt-1 flex flex-wrap items-center gap-2">
                    <span>
                      {skill.name} ({reason === "neverUsed" ? "never used" : `last used ${dateText(skill.lastUsedAt)}`})
                    </span>
                    <Button variant="outline" size="sm" onClick={() => void disable(skill.id)}>
                      Disable
                    </Button>
                  </div>
                ))}
              </div>
            ) : null}
          </>
        ) : null}
        {suggestionService ? (
          <div>
            <h4 className="font-medium">Create a skill from a task</h4>
            {tasks.length === 0 ? (
              <p className="text-muted-foreground">No finished tasks in this project yet.</p>
            ) : (
              tasks.map((task) => (
                <div key={task.taskId} className="mt-1 flex flex-wrap items-center gap-2">
                  <span className="min-w-0 truncate" title={task.title || "Untitled task"}>{task.title || "Untitled task"}</span>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void requestSkillReviewForTask(suggestionService, task, intl)}
                  >
                    Turn into skill…
                  </Button>
                </div>
              ))
            )}
            <p className="mt-1 text-ui-sm text-muted-foreground">
              The proposed skill appears in that task for you to review; nothing is saved until you press Save skill.
            </p>
          </div>
        ) : null}
      </div>
    </SettingsSubsection>
  );
}
