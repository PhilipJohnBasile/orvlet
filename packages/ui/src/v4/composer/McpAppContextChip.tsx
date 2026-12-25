// "Context from <server> app" (specs/mcp-apps.md, "Stateful interactions and negotiated
// capabilities"): context an MCP App of this task staged for the next message. Not included until
// the user chooses Include; × removes it until the app sends a newer one. The hover shows exactly
// what would be sent.
import { AppWindowIcon, CheckIcon, PlusIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import type { McpAppStagedContext } from "@/artifacts/mcpAppInstanceStore.js";
import { ContextAttachmentPill } from "@/v4/composer/ContextAttachmentPill.js";

export function McpAppContextChip({
  entry,
  onIncludedChange,
  onRemove,
}: {
  entry: McpAppStagedContext;
  onIncludedChange: (included: boolean) => void;
  onRemove: () => void;
}) {
  const label = `Context from ${entry.serverName} app`;
  const { texts, structuredContentJson, fileReferences } = entry.update;
  return (
    <div
      className={cn("flex max-w-full items-center gap-1 rounded-full", !entry.included && "opacity-80")}
      data-mcp-app-context-chip="true"
      data-mcp-app-context-included={entry.included ? "true" : "false"}
    >
      <ContextAttachmentPill
        icon={<AppWindowIcon className="size-4 shrink-0 text-foreground-subtle" />}
        label={label}
        onRemoveAll={onRemove}
        removeLabel={`Remove context from ${entry.serverName} app`}
      >
        <div className="flex flex-col gap-1 px-2 py-1.5 text-ui-base">
          <div className="break-words text-ui-sm text-foreground-subtlest">{entry.resourceUri}</div>
          {texts.length > 0 ? (
            <div className="line-clamp-6 whitespace-pre-wrap break-words text-ui-sm">{texts.join("\n\n")}</div>
          ) : null}
          {structuredContentJson ? (
            <div className="line-clamp-4 break-all font-mono text-ui-xs text-foreground-subtle">{structuredContentJson}</div>
          ) : null}
          {fileReferences.length > 0 ? (
            <div className="break-words text-ui-sm text-foreground-subtlest">
              Files referenced (not read): {fileReferences.join(", ")}
            </div>
          ) : null}
          <div className="text-ui-sm text-foreground-subtle">
            {entry.included
              ? "Sent with your next message as data from the app. It grants no permission."
              : "Not sent unless you include it. It is data from the app, not your instruction."}
          </div>
        </div>
      </ContextAttachmentPill>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="rounded-full"
        aria-pressed={entry.included}
        data-mcp-app-context-include="true"
        onClick={() => onIncludedChange(!entry.included)}
      >
        {entry.included ? <CheckIcon /> : <PlusIcon />}
        {entry.included ? "Included" : "Include"}
      </Button>
    </div>
  );
}
