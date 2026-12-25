/**
 * "When used as a task profile" fields of the agent editor (specs/agent-profiles.md): the prompt
 * size and the default permission mode a main-agent profile applies. Subagents ignore both.
 */
import type { AgentPermissionDefault, AgentPromptProfile } from "@orvlet/shared";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";

const UNSET = "unset";

export function SubagentTaskProfileFields({
  promptProfile,
  defaultPermissionMode,
  onPromptProfileChange,
  onDefaultPermissionModeChange,
}: {
  promptProfile: AgentPromptProfile | undefined;
  defaultPermissionMode: AgentPermissionDefault | undefined;
  onPromptProfileChange: (value: AgentPromptProfile | undefined) => void;
  onDefaultPermissionModeChange: (value: AgentPermissionDefault | undefined) => void;
}) {
  return (
    <div
      className="space-y-2 rounded-lg border border-border bg-card px-3 py-2.5"
      role="group"
      aria-label="When used as a task profile"
      data-testid="subagent-task-profile-fields"
    >
      <p className="text-ui-base font-medium text-foreground">When used as a task profile</p>
      <p className="text-ui-caption text-foreground-subtle">
        Chosen from the composer's Profile menu for a new task. A profile never grants more
        permission than you choose: Full access always asks you to confirm.
      </p>
      <div className="flex flex-wrap gap-3">
        <div className="flex flex-col gap-1 text-ui-base text-foreground-subtle">
          <span aria-hidden="true">Prompt size</span>
          <Select
            value={promptProfile ?? UNSET}
            onValueChange={(value) =>
              onPromptProfileChange(value === UNSET ? undefined : (value as AgentPromptProfile))
            }
          >
            <SelectTrigger size="lg" className="w-56 justify-between" aria-label="Prompt size">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={UNSET}>Each model's own setting</SelectItem>
              <SelectItem value="full">Full</SelectItem>
              <SelectItem value="compact">Compact</SelectItem>
              <SelectItem value="minimal">Minimal</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="flex flex-col gap-1 text-ui-base text-foreground-subtle">
          <span aria-hidden="true">Permission mode</span>
          <Select
            value={defaultPermissionMode ?? UNSET}
            onValueChange={(value) =>
              onDefaultPermissionModeChange(
                value === UNSET ? undefined : (value as AgentPermissionDefault),
              )
            }
          >
            <SelectTrigger size="lg" className="w-64 justify-between" aria-label="Permission mode">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={UNSET}>Keep the composer's mode</SelectItem>
              <SelectItem value="ask">Ask before changes</SelectItem>
              <SelectItem value="edit">Edit automatically</SelectItem>
              <SelectItem value="full">Full access (asks to confirm)</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>
    </div>
  );
}
