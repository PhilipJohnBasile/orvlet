// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Save a past prompt as a named global or project prompt template (specs/prompt-template-editor.md).
// The commands service writes the file; an existing name is refused, never overwritten.
import { useEffect, useMemo, useState } from "react";
import { ORVLET_COMMAND_AGENT_SOURCE } from "@orvlet/shared";
import {
  buildTemplateConfig,
  suggestArgumentHint,
  suggestTemplateName,
  validateTemplateDraft,
  type TemplateScope,
} from "@orvlet/shared/prompt-template-draft";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsFormTextarea } from "@/settings/SettingsFormTextarea.js";
import { useSaveAsTemplateStore } from "./saveAsTemplateStore.js";

export function SaveAsTemplateDialogHost() {
  const request = useSaveAsTemplateStore((state) => state.request);
  const close = useSaveAsTemplateStore((state) => state.close);
  if (!request) return null;
  return <SaveAsTemplateDialog key={`${request.workspacePath}\u0000${request.text}`} request={request} onClose={close} />;
}

function SaveAsTemplateDialog({
  request,
  onClose,
}: {
  request: NonNullable<ReturnType<typeof useSaveAsTemplateStore.getState>["request"]>;
  onClose: () => void;
}) {
  const { intl } = useOrvletIntl();
  const resolution = useWorkspaceServicesResolution(request.workspacePath, request.remoteSessionId, request.workspaceIdentity);
  const [name, setName] = useState(() => suggestTemplateName(request.text));
  const [scope, setScope] = useState<TemplateScope>("global");
  const [description, setDescription] = useState("");
  const [argumentHint, setArgumentHint] = useState(() => suggestArgumentHint(request.text));
  const [body, setBody] = useState(request.text);
  const [saving, setSaving] = useState(false);
  const validation = useMemo(
    () => validateTemplateDraft({ name, scope, description, argumentHint, body }, { kind: "create" }),
    [argumentHint, body, description, name, scope],
  );
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !saving) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, saving]);

  const save = async () => {
    if (!validation.ok || saving) return;
    setSaving(true);
    try {
      await resolution.services.commandsService.writeCommandFile({
        config: buildTemplateConfig({ name, scope, description, argumentHint, body }),
        agentSource: ORVLET_COMMAND_AGENT_SOURCE,
        storageLevel: scope === "project" ? "project" : "user",
        ...(scope === "project" ? { workspacePath: request.workspacePath } : {}),
      });
      toast(intl.formatMessage({ id: "promptTemplates.save.saved" }, { name: name.trim() }));
      onClose();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn("[SaveAsTemplate] The template could not be saved", { error: message });
      toast(
        /exists|already/i.test(message)
          ? intl.formatMessage({ id: "promptTemplates.save.exists" }, { name: name.trim() })
          : message,
      );
    } finally {
      setSaving(false);
    }
  };

  const nameError = validation.nameError
    ? intl.formatMessage({
        id: validation.nameError === "length" ? "promptTemplates.save.nameLength" : "promptTemplates.save.nameCharacters",
      })
    : null;
  return (
    <Dialog open onOpenChange={(open) => (!open && !saving ? onClose() : undefined)}>
      <DialogContent data-testid="save-as-template-dialog">
        <DialogHeader>
          <DialogTitle>{intl.formatMessage({ id: "promptTemplates.save.title" })}</DialogTitle>
          <DialogDescription>{intl.formatMessage({ id: "promptTemplates.save.description" })}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1 text-ui-base text-foreground-subtle">
            {intl.formatMessage({ id: "settings.commands.form.name.label" })}
            <Input type="text" value={name} onChange={(event) => setName(event.target.value)} />
            {nameError ? <span className="text-destructive">{nameError}</span> : null}
          </label>
          <fieldset className="flex items-center gap-4 text-ui-base text-foreground-subtle">
            <legend className="sr-only">{intl.formatMessage({ id: "settings.scope.label" })}</legend>
            {(["global", "project"] as const).map((value) => (
              <label key={value} className="flex items-center gap-1.5">
                <input type="radio" name="template-scope" checked={scope === value} onChange={() => setScope(value)} />
                {intl.formatMessage({ id: value === "global" ? "promptTemplates.save.scopeGlobal" : "promptTemplates.save.scopeProject" })}
              </label>
            ))}
          </fieldset>
          <label className="flex flex-col gap-1 text-ui-base text-foreground-subtle">
            {intl.formatMessage({ id: "settings.commands.form.description.label" })}
            <Input type="text" value={description} onChange={(event) => setDescription(event.target.value)} />
          </label>
          <label className="flex flex-col gap-1 text-ui-base text-foreground-subtle">
            {intl.formatMessage({ id: "settings.commands.form.argumentHint.label" })}
            <Input type="text" value={argumentHint} onChange={(event) => setArgumentHint(event.target.value)} />
          </label>
          <label className="flex flex-col gap-1 text-ui-base text-foreground-subtle">
            {intl.formatMessage({ id: "settings.commands.form.prompt.label" })}
            <SettingsFormTextarea rows={6} value={body} onChange={(event) => setBody(event.target.value)} />
            {validation.bodyError ? (
              <span className="text-destructive">
                {intl.formatMessage({ id: validation.bodyError === "required" ? "settings.commands.form.validation.promptRequired" : "promptTemplates.save.bodyTooLong" })}
              </span>
            ) : null}
          </label>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            {intl.formatMessage({ id: "common.cancel" })}
          </Button>
          <Button onClick={() => void save()} disabled={!validation.ok || saving}>
            {intl.formatMessage({ id: saving ? "common.saving" : "common.save" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
