// "From VS Code: src/app.ts:12–20" (specs/ide-companion.md, "The chip"): the context an IDE
// companion shared for this project. Not included until the user chooses Include; × removes it
// until the editor sends a newer one.
import { CheckIcon, CodeIcon, PlusIcon } from "lucide-react";
import { formatIdeContextLocation, ideAppLabel } from "@orvlet/shared";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { IdeContextEntry } from "@/mcp-bridge/ideContextStore.js";
import { ContextAttachmentPill } from "@/v4/composer/ContextAttachmentPill.js";

export function IdeContextChip({
  entry,
  onIncludedChange,
  onRemove,
}: {
  entry: IdeContextEntry;
  onIncludedChange: (included: boolean) => void;
  onRemove: () => void;
}) {
  const { intl } = useOrvletIntl();
  const { context, included } = entry;
  const app = ideAppLabel(context.app);
  const location = formatIdeContextLocation(context);
  const label = location
    ? intl.formatMessage({ id: "chat.ideContext.label" }, { app, location })
    : intl.formatMessage({ id: "chat.ideContext.labelNoFile" }, { app });
  const otherFiles = context.openFiles.filter((path) => path !== context.activeFile);
  const diagnostics = context.diagnostics ?? [];
  const visibleDiagnostics = diagnostics.slice(0, 5);
  const remainingDiagnostics = Math.max(0, diagnostics.length - visibleDiagnostics.length);
  return (
    <div
      className={cn("flex max-w-full items-center gap-1 rounded-full", !included && "opacity-80")}
      data-ide-context-chip="true"
      data-ide-context-included={included ? "true" : "false"}
    >
      <ContextAttachmentPill
        icon={<CodeIcon className="size-4 shrink-0 text-foreground-subtle" />}
        label={label}
        onRemoveAll={onRemove}
        removeLabel={intl.formatMessage({ id: "chat.ideContext.remove" }, { app })}
      >
        <div className="flex flex-col gap-1 px-2 py-1.5 text-ui-base">
          {context.selection ? (
            <div className="line-clamp-6 whitespace-pre-wrap break-words font-mono text-ui-sm">
              {context.selection.text}
            </div>
          ) : (
            <div className="text-foreground-subtle">
              {intl.formatMessage({ id: "chat.ideContext.noSelection" })}
            </div>
          )}
          {context.activeFile ? (
            <div className="break-words text-ui-sm text-foreground-subtlest">{context.activeFile}</div>
          ) : null}
          {otherFiles.length > 0 ? (
            <div className="break-words text-ui-sm text-foreground-subtlest">
              {intl.formatMessage(
                { id: "chat.ideContext.openFiles" },
                { count: String(otherFiles.length), files: otherFiles.slice(0, 8).join(", ") },
              )}
            </div>
          ) : null}
          {diagnostics.length > 0 ? (
            <div className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              <div>{intl.formatMessage({ id: "chat.ideContext.diagnostics" }, { count: String(diagnostics.length) })}</div>
              <div className="line-clamp-5 whitespace-pre-wrap break-words font-mono text-ui-xs">
                {visibleDiagnostics
                  .map((item) => `${item.severity} ${item.startLine}:${item.startColumn} ${item.message}${item.truncated ? " …" : ""}`)
                  .join("\n")}
              </div>
              {context.diagnosticsOmitted ? (
                <div>
                  {intl.formatMessage(
                    { id: "chat.ideContext.diagnosticsOmitted" },
                    { count: String(context.diagnosticsOmitted) },
                  )}
                </div>
              ) : remainingDiagnostics > 0 ? (
                <div>
                  {intl.formatMessage(
                    { id: "chat.ideContext.diagnosticsOmitted" },
                    { count: String(remainingDiagnostics) },
                  )}
                </div>
              ) : null}
            </div>
          ) : null}
          <div className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: included ? "chat.ideContext.includedHint" : "chat.ideContext.notIncludedHint" })}
          </div>
        </div>
      </ContextAttachmentPill>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="rounded-full"
        aria-pressed={included}
        data-ide-context-include="true"
        onClick={() => onIncludedChange(!included)}
      >
        {included ? <CheckIcon /> : <PlusIcon />}
        {intl.formatMessage({ id: included ? "chat.ideContext.included" : "chat.ideContext.include" })}
      </Button>
    </div>
  );
}
