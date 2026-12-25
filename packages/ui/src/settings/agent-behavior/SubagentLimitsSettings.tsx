// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Settings → Agent behavior → Subagents (specs/subagent-limits.md): whether subagents are allowed and how
// many may run at once in one chat, as a global default and an override for the open project. A change
// reaches open chats at their next idle point (their next turn), never a turn that is running.
import { useCallback, useEffect, useState } from "react";
import {
  SUBAGENT_CONCURRENCY_MAX,
  SUBAGENT_CONCURRENCY_MIN,
  isValidSubagentConcurrency,
  subagentProjectTag,
  type SubagentLimitsValue,
} from "@orvlet/shared/subagent-limits";
import type { SubagentLimitsView } from "@orvlet/services";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

type AllowedChoice = "inherit" | "allowed" | "off";

function choiceOf(value: SubagentLimitsValue): AllowedChoice {
  return value.allowed === undefined ? "inherit" : value.allowed ? "allowed" : "off";
}

function ScopeEditor({
  title,
  description,
  value,
  inheritOption,
  tag,
  onSave,
  onReset,
}: {
  title: string;
  description: string;
  value: SubagentLimitsValue;
  /** Project scope: the first choice follows the global default. */
  inheritOption: boolean;
  tag?: "Global" | "Custom";
  onSave: (next: SubagentLimitsValue) => Promise<void>;
  onReset?: () => Promise<void>;
}) {
  const [count, setCount] = useState(value.maxConcurrent === undefined ? "" : String(value.maxConcurrent));
  useEffect(() => setCount(value.maxConcurrent === undefined ? "" : String(value.maxConcurrent)), [value.maxConcurrent]);
  const parsed = count.trim() === "" ? undefined : Number(count);
  const countInvalid = parsed !== undefined && !isValidSubagentConcurrency(parsed);
  return (
    <SettingsSubsection title={title} description={description}>
      <SettingsRow
        label={
          <span className="flex items-center gap-2">
            Allow subagents
            {tag ? <Badge variant="secondary" data-testid="subagent-limits-tag">{tag}</Badge> : null}
          </span>
        }
        description="When off, the agent cannot start subagents in this scope."
        control={
          <Select
            value={choiceOf(value)}
            onValueChange={(next) => {
              const allowed = next === "inherit" ? undefined : next === "allowed";
              const { allowed: _previous, ...rest } = value;
              void onSave({ ...rest, ...(allowed === undefined ? {} : { allowed }) });
            }}
          >
            <SelectTrigger className="w-44" aria-label="Allow subagents">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {inheritOption ? <SelectItem value="inherit">Use the global default</SelectItem> : null}
              <SelectItem value="allowed">Allowed</SelectItem>
              <SelectItem value="off">Off</SelectItem>
            </SelectContent>
          </Select>
        }
      />
      <SettingsRow
        label="Subagents at once per chat"
        description={`A whole number from ${SUBAGENT_CONCURRENCY_MIN} to ${SUBAGENT_CONCURRENCY_MAX}. Leave empty for no limit${inheritOption ? " beyond the global default" : ""}.`}
        control={
          <div className="flex items-center gap-2">
            <Input
              type="number"
              min={SUBAGENT_CONCURRENCY_MIN}
              max={SUBAGENT_CONCURRENCY_MAX}
              step={1}
              className="w-24"
              aria-label="Subagents at once per chat"
              aria-invalid={countInvalid}
              value={count}
              onChange={(event) => setCount(event.target.value)}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={countInvalid || parsed === value.maxConcurrent}
              onClick={() => {
                const { maxConcurrent: _previous, ...rest } = value;
                void onSave({ ...rest, ...(parsed === undefined ? {} : { maxConcurrent: parsed }) });
              }}
            >
              Save
            </Button>
            {onReset ? (
              <Button size="sm" variant="ghost" onClick={() => void onReset()}>
                Reset
              </Button>
            ) : null}
          </div>
        }
      />
    </SettingsSubsection>
  );
}

export function SubagentLimitsSettings({
  workspacePath,
  workspaceIdentity,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
}) {
  const service = useOptionalServices()?.agentCustomizationService ?? null;
  const [view, setView] = useState<SubagentLimitsView | null>(null);
  const target = {
    ...(workspacePath ? { workspacePath } : {}),
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
  };
  const targetKey = `${workspacePath ?? ""}\u0000${workspaceIdentity ?? ""}`;

  useEffect(() => {
    if (!service) return;
    let active = true;
    service.getSubagentLimits(target).then(
      (next) => active && setView(next),
      (error: unknown) => active && toast(`Could not read the subagent limits: ${getErrorMessage(error)}`),
    );
    return () => {
      active = false;
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [service, targetKey]);

  const save = useCallback(
    async (scope: "global" | "project", value: SubagentLimitsValue | null) => {
      if (!service) return;
      try {
        const next = await service.saveSubagentLimits({
          ...target,
          save:
            scope === "global"
              ? { scope, value }
              : { scope, projectKey: workspaceIdentity?.trim() || workspacePath || "", value },
        });
        setView(next);
      } catch (error) {
        toast(`Could not save the subagent limits: ${getErrorMessage(error)}`, { variant: "warning" });
      }
    },
    // oxlint-disable-next-line react-hooks/exhaustive-deps
    [service, targetKey],
  );

  if (!service) return null;
  if (!view) return null;
  const projectKey = view.projectKey;
  const projectValue = projectKey ? (view.file.projects[projectKey] ?? {}) : {};
  return (
    <div className="space-y-8" data-testid="settings-subagent-limits">
      {view.invalid ? (
        <p className="text-ui-base text-destructive" role="alert">
          The subagent limits file could not be read, so no limits apply. Fix or remove it before saving.
        </p>
      ) : null}
      <ScopeEditor
        title="Subagents (all projects)"
        description="The default for every project. A change applies to open chats when their current turn ends."
        value={view.file.global}
        inheritOption={false}
        onSave={(value) => save("global", value)}
      />
      {projectKey ? (
        <ScopeEditor
          title="Subagents (this project)"
          description="Overrides the default for this project only. Reset returns it to the global default."
          value={projectValue}
          inheritOption
          tag={subagentProjectTag(view.file, projectKey)}
          onSave={(value) => save("project", value)}
          onReset={() => save("project", null)}
        />
      ) : null}
    </div>
  );
}
