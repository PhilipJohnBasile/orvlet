/**
 * Installed editor add-ons (specs/cross-editor-compatibility.md, "Editor add-on owner"): the syntax
 * grammars and file icon themes installed from other editors' declarative files, each with its
 * source, version and verbatim license, a Remove action, and the choice of file icon theme for the
 * file tree (Orvlet's built-in icons by default). Renders from the Host store; makes no network
 * request.
 */
import { useState } from "react";
import type { EditorAddonSummary } from "@orvlet/shared/editor-addons";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { applyEditorAddonList, useEditorAddons, type EditorAddonsService } from "@/editor-addons/editorAddonsClient.js";

const BUILTIN_ICON_THEME_VALUE = "__orvlet_builtin_icons__";

function sourceLine(addon: EditorAddonSummary): string {
  const { provenance } = addon;
  return [
    provenance.source === "open-vsx" ? `Open VSX ${provenance.packageId ?? ""}`.trim() : (provenance.fileLabel ?? "Local file"),
    provenance.version ? `v${provenance.version}` : undefined,
    provenance.publisher ? `by ${provenance.publisher}` : undefined,
    provenance.license ? `License: ${provenance.license}` : "License not stated by the source",
  ]
    .filter(Boolean)
    .join(" · ");
}

export function InstalledEditorAddonsView({
  service,
}: {
  service: EditorAddonsService | null;
}) {
  const { list } = useEditorAddons(service);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!service?.listEditorAddons) return null;
  const addons = list?.addons ?? [];
  const grammars = addons.filter((addon) => addon.kind === "grammar");
  const iconThemes = addons.filter((addon) => addon.kind === "icon-theme");

  const run = async (task: () => Promise<Awaited<ReturnType<NonNullable<EditorAddonsService["listEditorAddons"]>>>>) => {
    setBusy(true);
    setError(null);
    try {
      await applyEditorAddonList(service, await task());
    } catch (taskError) {
      logger.warn("[editor-addons] an add-on change failed", taskError);
      setError(taskError instanceof Error ? taskError.message : String(taskError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      className="flex flex-col gap-2.5 border-t border-border/75 pt-6"
      data-testid="installed-editor-addons"
    >
      <div className="space-y-1">
        <h2 className="text-ui-lg font-medium text-foreground">Installed editor add-ons</h2>
        <p className="text-ui-sm text-foreground-subtle">
          Syntax grammars and file icon themes installed from other editors&apos; declarative files. They are data
          only: grammars color the file editor with Orvlet&apos;s own syntax palette, and icons show in the file tree.
        </p>
      </div>
      {error ? (
        <p className="text-ui-sm text-destructive" data-testid="installed-editor-addons-error">
          {error}
        </p>
      ) : null}
      {service.setActiveFileIconTheme ? (
        <div className="flex flex-wrap items-center gap-2 text-ui-sm text-foreground">
          <span>File icons</span>
          <Select
            value={list?.activeIconThemeId ?? BUILTIN_ICON_THEME_VALUE}
            disabled={busy}
            onValueChange={(value) => {
              const id = value === BUILTIN_ICON_THEME_VALUE ? null : value;
              void run(() => service.setActiveFileIconTheme!({ id }));
            }}
          >
            <SelectTrigger
              aria-label="File icons"
              className="h-8 w-56 text-ui-sm"
              data-testid="installed-editor-addons-icon-theme"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={BUILTIN_ICON_THEME_VALUE}>Orvlet built-in icons</SelectItem>
              {iconThemes.map((theme) => (
                <SelectItem key={theme.id} value={theme.id}>
                  {theme.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ) : null}
      {addons.length === 0 ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="installed-editor-addons-empty">
          None yet. Find file icon themes and languages on Open VSX in Import from another editor.
        </p>
      ) : (
        <ul className="flex flex-col gap-1">
          {[...grammars, ...iconThemes].map((addon) => (
            <li
              key={addon.id}
              className="flex items-start justify-between gap-2 rounded-md border border-border bg-card px-2 py-1.5"
              data-testid="installed-editor-addon"
              data-addon-kind={addon.kind}
              data-addon-id={addon.id}
            >
              <span className="min-w-0">
                <span className="block text-ui-sm font-medium text-foreground">
                  {addon.kind === "grammar"
                    ? `${addon.label} syntax (${[...(addon.extensions ?? []), ...(addon.filenames ?? [])].slice(0, 6).join(", ")})`
                    : `${addon.label} file icons (${addon.iconCount ?? 0})`}
                  {addon.id === list?.activeIconThemeId ? (
                    <span className="text-foreground-subtle"> · In use</span>
                  ) : null}
                </span>
                <span className="block text-ui-sm text-foreground-subtle">{sourceLine(addon)}</span>
              </span>
              {service.removeEditorAddon ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void run(() => service.removeEditorAddon!({ id: addon.id }))}
                  data-testid="installed-editor-addon-remove"
                >
                  Remove
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Wires the list to this window's Host plugin management service. */
export function InstalledEditorAddons() {
  const service = useOptionalBaseWorkspaceServices()?.pluginManagementService ?? null;
  return <InstalledEditorAddonsView service={service} />;
}
