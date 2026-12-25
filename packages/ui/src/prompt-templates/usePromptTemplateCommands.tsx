// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Composer wiring of `/template` and the "Create a template" row (specs/prompt-template-slots.md).
// The saved templates are the user's and plugins' command files, read through the commands service;
// this hook keeps no copy of them.
import { useCallback, useMemo, useState, type ReactNode } from "react";
import type { OrvletCommand } from "@orvlet/shared";
import { parseTemplateSlots } from "@orvlet/shared/prompt-template-slots";
import { stripFrontmatter } from "@orvlet/shared/prompt-template-text";
import { toast } from "@/components/ui/toast.js";
import { useCommands } from "@/hooks/useCommands.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { setPendingSettingsPluginIntent } from "@/lib/settingsNavigation.js";
import { requestBeginTemplateSlots } from "@/lib/templateSlotBus.js";
import type { AppSlashCommand } from "@/slashCommandHelpers.js";
import { PromptTemplatePickerDialog } from "./PromptTemplatePickerDialog.js";

export function usePromptTemplateCommands(input: {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  cliSlashCommandNames: ReadonlySet<string>;
  openSettingsTab: (() => void) | undefined;
}): { appCommands: AppSlashCommand[]; dialog: ReactNode } {
  const { workspacePath, workspaceIdentity, remoteSessionId, cliSlashCommandNames, openSettingsTab } = input;
  const { intl } = useOrvletIntl();
  const [open, setOpen] = useState(false);
  const resolution = useWorkspaceServicesResolution(workspacePath, remoteSessionId, workspaceIdentity);
  const { commands, loading } = useCommands({
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    commandsService: resolution.services.commandsService,
    enabled: resolution.rpcReady,
  });
  const templates = useMemo(() => commands.filter((command) => command.enabled), [commands]);
  const createTemplate = useCallback(() => {
    setOpen(false);
    setPendingSettingsPluginIntent("commands");
    openSettingsTab?.();
  }, [openSettingsTab]);
  const pick = useCallback(
    (template: OrvletCommand) => {
      const body = template.prompt?.trim() ? template.prompt : stripFrontmatter(template.content ?? "");
      const parsed = parseTemplateSlots(body, template.argumentHint);
      if (!requestBeginTemplateSlots(parsed)) {
        toast(intl.formatMessage({ id: "promptTemplates.picker.noComposer" }));
        return;
      }
      setOpen(false);
    },
    [intl],
  );
  const appCommands = useMemo<AppSlashCommand[]>(() => {
    const rows: AppSlashCommand[] = [];
    if (!cliSlashCommandNames.has("template")) {
      rows.push({
        value: "template",
        description: intl.formatMessage({ id: "promptTemplates.slash.description" }),
        keywords: ["template", "templates", "saved prompt", "placeholder", "slots"],
        run: () => setOpen(true),
      });
    }
    // The row that ends the menu while there is nothing to pick (specs/prompt-template-slots.md).
    if (templates.length === 0 && !loading && !cliSlashCommandNames.has("create-template")) {
      rows.push({
        value: "create-template",
        description: intl.formatMessage({ id: "promptTemplates.create" }),
        keywords: ["create", "new template"],
        run: createTemplate,
      });
    }
    return rows;
  }, [cliSlashCommandNames, createTemplate, intl, loading, templates.length]);
  const dialog = (
    <PromptTemplatePickerDialog
      open={open}
      onOpenChange={setOpen}
      templates={templates}
      loading={loading}
      onPick={pick}
      onCreate={createTemplate}
    />
  );
  return { appCommands, dialog };
}
