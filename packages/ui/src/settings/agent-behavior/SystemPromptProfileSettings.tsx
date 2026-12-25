// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Settings → Agent behavior → System prompt profile subsection
 * (specs/compact-prompt-profiles-and-state-handoff.md, ledger row #3280).
 */
import {
  isSystemPromptProfileId,
  type PromptToolSummaryInput,
  type SystemPromptProfileId,
} from "@orvlet/shared/system-prompt-profiles";
import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SystemPromptProfileSelector } from "@/settings/SystemPromptProfileSelector.js";

const DEFAULT_CORE_TOOL_SUMMARIES: readonly PromptToolSummaryInput[] = [
  { name: "Read", description: "Read repository files with optional line ranges." },
  { name: "Edit", description: "Apply exact targeted text replacements in files." },
  { name: "Write", description: "Create or overwrite a file in the workspace." },
  { name: "Bash", description: "Execute workspace shell commands under sandbox and approval rules." },
  { name: "Glob", description: "Locate files matching glob patterns in the workspace." },
  { name: "KnowledgeSearch", description: "Search local indexed knowledge collections with page citations." },
];

export function SystemPromptProfileSettings() {
  const { settings, update } = useSettings();
  const value: SystemPromptProfileId = isSystemPromptProfileId(settings?.systemPromptProfile)
    ? settings.systemPromptProfile
    : "frontier-full";

  return (
    <SettingsSubsection
      title="System prompt profile"
      description="Control default system-prompt verbosity and tool scaffolding for local and cloud models while keeping every safety and approval rule intact. Use /handoff-file in chat to carry verified progress into a fresh session via an editable Markdown state brief."
    >
      <div className="px-4 py-3" data-testid="settings-system-prompt-profile">
        <SystemPromptProfileSelector
          embedded
          value={value}
          contextWindowTokens={null}
          tools={DEFAULT_CORE_TOOL_SUMMARIES}
          disabled={!settings}
          onChange={(next) => {
            void update({ systemPromptProfile: next }).catch((error: unknown) =>
              toast(`Could not save system prompt profile: ${getErrorMessage(error)}`, {
                variant: "warning",
              }),
            );
          }}
        />
      </div>
    </SettingsSubsection>
  );
}
