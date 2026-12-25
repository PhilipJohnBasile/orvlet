// Settings → Git → Agent Git rules (specs/git-agent-policy.md): whether the agent may force-push and
// the co-author trailer a managed hook adds to commits made in agent tasks. Stored in `gitWorkflow`;
// the Host sends the resolved rules to each agent runtime.
import { useEffect, useState } from "react";
import {
  DEFAULT_AGENT_COMMIT_TRAILER,
  validateAgentCommitCoAuthorLabel,
  type AgentCommitCoAuthorMode,
  type GitWorkflowSettings,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

export function GitAgentRulesSettings({
  stored,
  saving,
  save,
}: {
  stored: GitWorkflowSettings;
  saving: boolean;
  save: (patch: Partial<GitWorkflowSettings>, message: string) => Promise<void>;
}) {
  const mode: AgentCommitCoAuthorMode = stored.agentCommitCoAuthor?.mode ?? "default";
  const [label, setLabel] = useState("");
  useEffect(() => {
    setLabel(stored.agentCommitCoAuthor?.label ?? "");
  }, [stored.agentCommitCoAuthor?.label]);
  const labelError = mode === "custom" && label.trim() ? validateAgentCommitCoAuthorLabel(label) : null;
  const saveMode = (next: AgentCommitCoAuthorMode) =>
    void save(
      { agentCommitCoAuthor: { mode: next, ...(stored.agentCommitCoAuthor?.label ? { label: stored.agentCommitCoAuthor.label } : {}) } },
      next === "off" ? "Agent commits get no co-author trailer." : next === "custom" ? "Agent commits use your co-author label." : "Agent commits use the default co-author trailer.",
    );
  return (
    <SettingsSubsection
      title="Agent Git rules"
      description="Rules for the Git commands the agent runs in a task. New and reopened tasks use them. Your own Git pane actions are not affected."
    >
      <SwitchRow
        label="Allow the agent to force-push"
        description="Off by default: a command that force-pushes (-f, --force, --force-with-lease, a +refspec or --mirror) is refused before it runs and before any approval is asked. Turning it on only allows the command to be proposed; the usual approvals still apply."
        checked={stored.allowAgentForcePush === true}
        disabled={saving}
        testId="settings-git-agent-force-push"
        onChange={(checked) =>
          void save({ allowAgentForcePush: checked }, checked ? "The agent may propose force pushes." : "Force pushes by the agent are refused.")
        }
      />
      <SwitchRow
        label="Let the agent create and list worktrees"
        description="Turns on the agent's app_list_worktrees and app_create_worktree tools for trusted local projects. Listing never asks; every creation asks for your approval, adds a separate checkout on a new branch under Orvlet's worktrees folder and leaves your project folder alone. Off by default."
        checked={stored.agentWorktreeTools === true}
        disabled={saving}
        testId="settings-git-agent-worktree-tools"
        onChange={(checked) =>
          void save({ agentWorktreeTools: checked }, checked ? "The agent may use the worktree tools." : "The agent's worktree tools are off.")
        }
      />
      <SettingsRow
        label="Co-author trailer on agent commits"
        description={`A managed prepare-commit-msg hook adds the trailer to commits the agent makes with the Bash tool, then runs the repository's own hooks. Default: ${DEFAULT_AGENT_COMMIT_TRAILER}`}
        control={
          <Select value={mode} disabled={saving} onValueChange={(value) => saveMode(value as AgentCommitCoAuthorMode)}>
            <SelectTrigger size="lg" className="w-56 justify-between" aria-label="Co-author trailer" data-testid="settings-git-agent-coauthor-mode">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="default">Default label</SelectItem>
              <SelectItem value="custom">Custom label</SelectItem>
              <SelectItem value="off">No trailer</SelectItem>
            </SelectContent>
          </Select>
        }
      />
      {mode === "custom" ? (
        <SettingsRow
          label="Custom label"
          description={labelError ?? "Name or Name <name@example.com>. Without an address the reserved noreply@orvlet.invalid is used."}
          control={
            <div className="flex items-center gap-2">
              <Input
                aria-label="Co-author label"
                className="w-64"
                value={label}
                placeholder="Orvlet"
                data-testid="settings-git-agent-coauthor-label"
                onChange={(event) => setLabel(event.target.value)}
              />
              <Button
                type="button"
                size="sm"
                disabled={saving || !label.trim() || labelError !== null || label.trim() === (stored.agentCommitCoAuthor?.label ?? "")}
                data-testid="settings-git-agent-coauthor-save"
                onClick={() => void save({ agentCommitCoAuthor: { mode: "custom", label: label.trim() } }, "Saved the co-author label.")}
              >
                Save
              </Button>
            </div>
          }
        />
      ) : null}
    </SettingsSubsection>
  );
}
