import { readWebElementComponentContext } from "@/lib/webElementComponentContext.js";
import { Globe2Icon, MousePointer2Icon, Trash2Icon } from "lucide-react";
import type { AttachmentHoverCardContentProps } from "@/components/ai-elements/attachments.js";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  isWebElementContextCurrent,
  type WebElementContextComposerAttachment,
} from "@/lib/webElementContext.js";
import { ContextAttachmentPill } from "@/v4/composer/ContextAttachmentPill.js";

function getElementTitle(context: WebElementContextComposerAttachment) {
  return (
    context.accessibleName || context.text || context.selector || context.tagName.toLowerCase()
  );
}

function getElementMeta(context: WebElementContextComposerAttachment) {
  const role = context.role ? `role=${context.role}` : null;
  const tagName = context.tagName.toLowerCase();
  return [tagName, role].filter(Boolean).join(" · ");
}

export function WebElementContextAttachmentChip({
  contexts,
  contentAlign = "start",
  onRemove,
  onRemoveAll,
}: {
  contexts: readonly WebElementContextComposerAttachment[];
  contentAlign?: AttachmentHoverCardContentProps["align"];
  onRemove?: (id: string) => void;
  onRemoveAll?: () => void;
}) {
  const { intl } = useOrvletIntl();
  if (contexts.length === 0) {
    return null;
  }

  const label = intl.formatMessage(
    {
      id: contexts.length === 1 ? "chat.webElements.one" : "chat.webElements.many",
    },
    { count: String(contexts.length) },
  );
  const removeLabel = intl.formatMessage({ id: "chat.webElements.remove" });

  return (
    <ContextAttachmentPill
      contentAlign={contentAlign}
      icon={<MousePointer2Icon className="size-4 shrink-0 text-foreground-subtle" />}
      label={label}
      onRemoveAll={onRemoveAll}
      removeLabel={removeLabel}
    >
      {contexts.map((context) => (
        <div
          key={context.id}
          data-mention-pending={context.revalidating ? "true" : undefined}
          data-web-element-revalidation={context.revalidating ? "pending" : "settled"}
          className={`group/context flex min-h-7 cursor-default gap-2 rounded-lg px-2 py-1 text-ui-base/relaxed text-foreground hover:bg-menu-hover${
            context.revalidating ? " outline-dashed -outline-offset-1 outline-1 outline-foreground-subtle" : ""
          }`}
        >
          <Globe2Icon className="mt-1 size-4 shrink-0 text-foreground-subtle" />
          <div className="min-w-0 flex-1">
            <div className="truncate font-medium">{getElementTitle(context)}</div>
            <div className="truncate font-mono text-ui-base text-foreground-subtle">
              {getElementMeta(context)}
            </div>
            <div className="truncate text-ui-base text-foreground-subtlest">
              {context.pageTitle || context.pageUrl}
            </div>
            <WebElementComponentDetails context={context} />
            {context.comment ? (
              <div className="break-words text-ui-base">Feedback: {context.comment}</div>
            ) : null}
          </div>
          {onRemove ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="mt-0.5 size-5 shrink-0 rounded-sm text-foreground-subtle opacity-0 transition-opacity hover:text-foreground group-hover/context:opacity-100"
              aria-label={removeLabel}
              title={removeLabel}
              onClick={(event) => {
                event.stopPropagation();
                onRemove(context.id);
              }}
            >
              <Trash2Icon className="size-3.5" />
            </Button>
          ) : null}
        </div>
      ))}
    </ContextAttachmentPill>
  );
}

/** Shared by the unsent attachment and transcript preview; all values render as text. */
export function WebElementComponentDetails({
  context,
}: {
  context: WebElementContextComposerAttachment;
}) {
  if (!isWebElementContextCurrent(context)) {
    return (
      <div className="text-ui-base text-foreground-subtle">
        Selection is stale · Component metadata unavailable · Source unavailable
      </div>
    );
  }
  const component = readWebElementComponentContext(context.component);
  if (component.status === "unavailable") {
    return (
      <div className="text-ui-base text-foreground-subtle">
        Component metadata unavailable · Source unavailable
      </div>
    );
  }
  return (
    <div className="space-y-1 break-words text-ui-base text-foreground-subtle">
      <div>
        Component: <span className="font-mono">{component.name}</span>
      </div>
      <div>
        Props: <span className="font-mono">{JSON.stringify(component.props)}</span>
      </div>
      {component.redactedProps.length > 0 ? (
        <div>Redacted props: {component.redactedProps.join(", ")}</div>
      ) : null}
      <div>
        {component.source.status === "available"
          ? `Declared source: ${component.source.path}:${component.source.line}${component.source.column ? `:${component.source.column}` : ""}`
          : "Source unavailable"}
      </div>
    </div>
  );
}
