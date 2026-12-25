// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Picker of saved prompt templates (specs/prompt-template-slots.md). Choosing one places its text in
// the composer with its placeholders marked; nothing is sent.
import { useMemo, useState } from "react";
import type { OrvletCommand } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Command, CommandDialog, CommandInput, CommandItem, CommandList } from "@/components/ui/command.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

export function PromptTemplatePickerDialog({
  open,
  onOpenChange,
  templates,
  loading,
  onPick,
  onCreate,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  templates: readonly OrvletCommand[];
  loading: boolean;
  onPick: (template: OrvletCommand) => void;
  onCreate: () => void;
}) {
  const { intl } = useOrvletIntl();
  const [query, setQuery] = useState("");
  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return needle
      ? templates.filter((template) => `${template.name} ${template.description ?? ""}`.toLowerCase().includes(needle))
      : templates;
  }, [query, templates]);
  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title={intl.formatMessage({ id: "promptTemplates.picker.title" })}
      description={intl.formatMessage({ id: "promptTemplates.picker.hint" })}
    >
      <Command shouldFilter={false} loop label={intl.formatMessage({ id: "promptTemplates.picker.title" })}>
        <CommandInput
          value={query}
          onValueChange={setQuery}
          placeholder={intl.formatMessage({ id: "promptTemplates.picker.filter" })}
        />
        <CommandList className="max-h-96">
          {templates.length === 0 ? (
            <div className="flex flex-col items-start gap-2 px-4 py-5 text-ui-sm text-foreground-subtle">
              <span>{intl.formatMessage({ id: loading ? "promptTemplates.picker.loading" : "promptTemplates.picker.empty" })}</span>
              {loading ? null : (
                <Button size="sm" onClick={onCreate}>
                  {intl.formatMessage({ id: "promptTemplates.create" })}
                </Button>
              )}
            </div>
          ) : shown.length === 0 ? (
            <div className="px-4 py-5 text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "promptTemplates.picker.noMatches" })}
            </div>
          ) : (
            shown.map((template) => (
              <CommandItem key={template.id} value={template.id} onSelect={() => onPick(template)}>
                <span className="shrink-0 text-ui-base text-foreground">/{template.name}</span>
                {template.argumentHint ? (
                  <span className="shrink-0 text-ui-sm text-foreground-subtlest">{template.argumentHint}</span>
                ) : null}
                {template.description ? (
                  <span className="min-w-0 flex-1 truncate text-ui-sm text-foreground-subtle">{template.description}</span>
                ) : null}
              </CommandItem>
            ))
          )}
        </CommandList>
      </Command>
    </CommandDialog>
  );
}
