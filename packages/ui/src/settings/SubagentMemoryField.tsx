/**
 * The agent editor's Memory field (specs/agent-profiles.md, "Per-agent memory in the editor"): the
 * subagent's own persistent memory folder, or none.
 */
import type { AgentMemoryScope } from "@orvlet/shared";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

const OFF = "off";

export const SUBAGENT_MEMORY_LABELS: Record<AgentMemoryScope | typeof OFF, string> = {
  off: "Off",
  user: "Your memory (all projects)",
  project: "This project, shared",
  local: "This project, only on this Mac",
};

export function SubagentMemoryField({
  memory,
  onChange,
}: {
  memory: AgentMemoryScope | undefined;
  onChange: (value: AgentMemoryScope | undefined) => void;
}) {
  return (
    <div className="space-y-2 rounded-lg border border-border bg-card px-3 py-2.5" data-testid="subagent-memory-field">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-ui-base font-medium text-foreground">Memory</p>
          <p className="text-ui-caption text-foreground-subtle">
            Gives this agent its own memory folder that it reads at the start and keeps up to date. "This project,
            shared" is stored in the repository; the other choices stay on this Mac. Writes still ask like any
            other change.
          </p>
        </div>
        <Select value={memory ?? OFF} onValueChange={(value) => onChange(value === OFF ? undefined : (value as AgentMemoryScope))}>
          <SelectTrigger size="lg" className="w-64 justify-between" aria-label="Memory" data-testid="subagent-memory-select">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {(Object.keys(SUBAGENT_MEMORY_LABELS) as Array<AgentMemoryScope | typeof OFF>).map((value) => (
              <SelectItem key={value} value={value}>
                {SUBAGENT_MEMORY_LABELS[value]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </div>
  );
}
