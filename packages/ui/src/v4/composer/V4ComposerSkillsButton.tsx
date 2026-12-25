// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Composer Skills button (specs/skill-catalog-idle-refresh.md, "Skills badge"): lists the skills this task can
 * use and shows a badge when a skill folder changed on disk since the list was last looked at. An open task
 * picks the change up at its next turn without a reload; opening the list clears the badge.
 */
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { SparklesIcon } from "lucide-react";
import type { SkillSummary } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

/** Events inside this window after a watcher starts are its own start-up noise. */
const WATCH_SETTLE_MS = 400;

function useSkillFolderChanged(workspacePath: string, workspaceIdentity: string | null | undefined) {
  const { services } = useWorkspaceServicesResolution(workspacePath, null, workspaceIdentity ?? null);
  const { skillsService, fileWatcherService } = services;
  const [changed, setChanged] = useState(false);
  useEffect(() => {
    setChanged(false);
    if (!skillsService.roots || !fileWatcherService) return undefined;
    let stopped = false;
    const watcherIds: string[] = [];
    const subscriptions: Array<{ dispose(): void }> = [];
    void skillsService
      .roots({ workspacePath })
      .then(async ({ workspaceRoot, userRoot }) => {
        const startedAt = Date.now();
        for (const path of new Set([workspaceRoot, userRoot])) {
          try {
            const { id } = await fileWatcherService.watch({ path, recursive: true });
            if (stopped) {
              void fileWatcherService.unwatch({ id }).catch(() => undefined);
              return;
            }
            watcherIds.push(id);
            subscriptions.push(
              fileWatcherService.onDynamicChange(id)(() => {
                if (Date.now() - startedAt > WATCH_SETTLE_MS) setChanged(true);
              }),
            );
          } catch {
            // A skills folder that does not exist yet cannot be watched; the next list shows what is there.
          }
        }
      })
      .catch((error: unknown) => logger.warn("[skills] could not read the skill folders to watch", error));
    return () => {
      stopped = true;
      for (const subscription of subscriptions) subscription.dispose();
      for (const id of watcherIds) void fileWatcherService.unwatch({ id }).catch(() => undefined);
    };
  }, [fileWatcherService, skillsService, workspacePath]);
  return { changed, acknowledge: useCallback(() => setChanged(false), []), skillsService };
}

function V4ComposerSkillsButtonImpl({
  workspacePath,
  workspaceIdentity,
  disabled,
}: {
  workspacePath: string;
  workspaceIdentity?: string | null;
  disabled?: boolean;
}) {
  const { changed, acknowledge, skillsService } = useSkillFolderChanged(workspacePath, workspaceIdentity);
  const [open, setOpen] = useState(false);
  const [skills, setSkills] = useState<SkillSummary[] | null>(null);
  const requested = useRef(0);
  useEffect(() => {
    if (!open) return;
    const ticket = ++requested.current;
    setSkills(null);
    void skillsService
      .list({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) })
      .then((result) => {
        if (ticket === requested.current) setSkills(result.skills);
      })
      .catch((error: unknown) => logger.warn("[skills] could not list skills", error));
  }, [open, skillsService, workspaceIdentity, workspacePath]);
  const label = changed ? "Skills (changed on disk)" : "Skills";
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) acknowledge();
      }}
    >
      <ControlHintTooltip title={label}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-md"
            disabled={disabled}
            aria-label={label}
            data-testid="v4-composer-skills"
            data-skills-changed={changed ? "true" : "false"}
            className="relative"
          >
            <SparklesIcon className="size-4" />
            {changed ? (
              <span
                aria-hidden="true"
                data-testid="v4-composer-skills-badge"
                className="absolute right-1 top-1 size-2 rounded-full bg-primary"
              />
            ) : null}
          </Button>
        </PopoverTrigger>
      </ControlHintTooltip>
      <PopoverContent align="start" className="w-80 p-3" data-testid="v4-composer-skills-panel">
        <p className="text-ui-sm font-medium text-foreground">Skills</p>
        <p className="mb-2 text-ui-sm text-foreground-subtle">
          Changes to skill folders apply to this task at its next turn. Turn skills on or off in Settings.
        </p>
        {skills === null ? (
          <p className="text-ui-sm text-foreground-subtle">Loading skills…</p>
        ) : skills.length === 0 ? (
          <p className="text-ui-sm text-foreground-subtle">No skills yet.</p>
        ) : (
          <ul className="max-h-60 space-y-1 overflow-auto" data-testid="v4-composer-skills-list">
            {skills.map((skill) => (
              <li key={skill.id} className="flex items-center justify-between gap-2 text-ui-sm" data-skill-name={skill.name} data-skill-enabled={skill.enabled ? "true" : "false"}>
                <span className="truncate text-foreground">{skill.name}</span>
                <span className="shrink-0 text-foreground-subtle">{skill.enabled ? "On" : "Off"}</span>
              </li>
            ))}
          </ul>
        )}
      </PopoverContent>
    </Popover>
  );
}

export const V4ComposerSkillsButton = memo(V4ComposerSkillsButtonImpl);
