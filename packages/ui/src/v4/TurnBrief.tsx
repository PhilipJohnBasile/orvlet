import { useState } from "react";
import { ChevronRightIcon, Loader2Icon, TextIcon } from "lucide-react";
import type { TurnHeaderRow } from "@orvlet/shared/orvlet-protocol-v4";
import { cn } from "@/components/lib/utils.js";
import { quietRowChevronClass, quietRowClass, quietRowIconClass } from "@/components/ui/quiet-row.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { useTurnBrief } from "@/v4/useTurnBrief.js";
import type { ConversationRowRenderContext } from "@/v4/conversationRowContext.js";

export function TurnBrief({
  header,
  context,
  showPreference,
}: {
  header: TurnHeaderRow;
  context: ConversationRowRenderContext;
  showPreference: boolean;
}) {
  const identity = JSON.stringify([
    context.workspaceIdentity?.trim() || context.workspacePath,
    context.sessionId,
    context.logEpoch,
    header.entityId,
  ]);
  const { run, busy, error } = useTurnBrief(context.onTurnBriefCommand, identity);
  const [modelSource, setModelSource] = useState<"recorded" | "task">("recorded");
  const [open, setOpen] = useState(false);
  const brief = header.brief;
  if (header.state === "running" || header.executionKind === "controlOnly" || !header.entityId)
    return null;
  if (!context.onTurnBriefCommand && !brief) return null;
  const pending = brief?.status === "pending";
  const model = brief ? `${brief.providerId}/${brief.modelId}` : undefined;
  return (
    <section className="min-w-0" aria-label="Turn brief">
      <Collapsible open={open} onOpenChange={setOpen}>
        <div className="flex min-w-0 items-center gap-2">
          <CollapsibleTrigger asChild>
            <Button
              variant="ghost"
              className={cn(quietRowClass, "h-auto justify-start font-normal")}
              aria-label="Turn summary"
              data-testid="turn-brief-toggle"
            >
              {pending ? (
                <Loader2Icon className="size-4 shrink-0 animate-spin text-foreground-subtlest" />
              ) : (
                <TextIcon className={quietRowIconClass} />
              )}
              <span>Summary</span>
              <ChevronRightIcon
                aria-hidden
                className={cn(quietRowChevronClass, open && "rotate-90")}
              />
              <span className="min-w-0 truncate font-normal">
                {pending
                  ? "Generating…"
                  : brief?.error
                    ? "Unavailable · view details"
                    : brief?.status === "ready"
                      ? open
                        ? ""
                        : brief.text
                      : context.turnBriefsEnabled && showPreference
                        ? "Automatic"
                        : ""}
              </span>
            </Button>
          </CollapsibleTrigger>
          {pending && context.onTurnBriefCommand ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => void run("cancelTurnBrief", { attemptId: brief.attemptId })}
            >
              Cancel brief
            </Button>
          ) : null}
        </div>
        <CollapsibleContent>
          <div
            className="my-2 ml-2 space-y-3 border-l border-border pl-4"
            data-testid="turn-brief-controls"
          >
            {brief?.status === "ready" ? (
              <p className="text-ui-sm break-words">{brief.text}</p>
            ) : null}
            {pending ? (
              <p className="text-ui-sm text-foreground-subtle" role="status">
                Generating a short recap…
              </p>
            ) : null}
            {brief?.error ? (
              <p className="text-ui-sm text-foreground-subtle" role="status">
                {brief.error}
              </p>
            ) : null}
            {context.onTurnBriefCommand ? (
              <>
                {!pending ? (
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <Select
                      value={modelSource}
                      onValueChange={(value) => setModelSource(value as "recorded" | "task")}
                      disabled={busy}
                    >
                      <SelectTrigger
                        aria-label="Model for turn brief"
                        className="w-auto min-w-0 max-w-full"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="recorded">This reply’s model</SelectItem>
                        <SelectItem value="task">
                          Current task model: {context.turnBriefModelLabel || "none selected"}
                        </SelectItem>
                      </SelectContent>
                    </Select>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={() =>
                        void run("generateTurnBrief", {
                          target: { rowId: header.rowId, entityId: header.entityId! },
                          modelSource,
                        })
                      }
                    >
                      {brief ? "Retry brief" : "Generate brief"}
                    </Button>
                  </div>
                ) : null}
                <p className="text-ui-sm text-foreground-subtle">
                  Creates a short recap with the selected model. Provider charges may apply.
                </p>
                {showPreference ? (
                  <label className="flex items-start gap-2 text-ui-sm">
                    <Checkbox
                      checked={context.turnBriefsEnabled === true}
                      disabled={busy}
                      aria-label="Automatically brief future turns in this task"
                      onCheckedChange={(checked) =>
                        void run("setTurnBriefs", { enabled: checked === true })
                      }
                    />
                    <span>
                      Summarize future replies{" "}
                      <span className="text-foreground-subtle">using each reply’s model</span>
                    </span>
                  </label>
                ) : null}
              </>
            ) : null}
            {model ? (
              <p className="text-ui-xs text-foreground-subtle break-all">
                {model} · {brief?.usage?.inputTokens ?? "Unknown"} input /{" "}
                {brief?.usage?.outputTokens ?? "unknown"} output tokens
                {` · ${brief?.usage?.costUsd === undefined ? "Cost unknown" : `$${brief.usage.costUsd.toFixed(6)}`}`}
                {brief?.inputTruncated ? " · Input shortened" : ""}
              </p>
            ) : null}
          </div>
        </CollapsibleContent>
      </Collapsible>
      {error ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}
