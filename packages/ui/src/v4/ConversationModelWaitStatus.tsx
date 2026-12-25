import { useEffect, useState, type ComponentPropsWithoutRef } from "react";
import { LoaderIcon } from "lucide-react";
import { ChatLoading } from "@/components/ai-elements/chat-loading.js";
import { Progress } from "@/components/ui/progress.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { formatConversationWorkDuration } from "@/v4/conversationWorkDuration.js";
import { nextModelWaitTickDelayMs, resolveModelWaitElapsedMs } from "@/v4/modelWaitStatus.js";

/**
 * Loading row of a running turn whose model request has not streamed its first token
 * (specs/provider-neutral-models.md "Waiting for the first token"). The first two seconds keep the
 * plain spinner; after that the row names the wait and counts elapsed seconds locally.
 */
export function ConversationModelWaitStatus({
  startedAt,
  progress,
  ...props
}: {
  startedAt: number;
  /** Prompt positions processed of the total, when the server streams prompt progress. */
  progress?: { processed: number; total: number };
} & ComponentPropsWithoutRef<"div">) {
  const { intl, locale } = useOrvletIntl();
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      timer = setTimeout(
        () => {
          setNow(Date.now());
          schedule();
        },
        nextModelWaitTickDelayMs(startedAt, Date.now()),
      );
    };
    setNow(Date.now());
    schedule();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [startedAt]);

  const elapsedMs = resolveModelWaitElapsedMs(startedAt, now);
  if (progress && progress.total > 0) {
    // specs/provider-neutral-models.md "Waiting for the first token": a progress bar while the
    // prompt is processed, when the server reports it.
    const processed = Math.min(progress.processed, progress.total);
    const numbers = new Intl.NumberFormat(locale);
    const label = intl.formatMessage(
      { id: "chat.modelWait.promptProgress" },
      { processed: numbers.format(processed), total: numbers.format(progress.total) },
    );
    return (
      <div
        {...props}
        data-orvlet-model-wait="true"
        data-orvlet-model-wait-progress="true"
        className="flex min-w-0 items-center gap-2 text-ui-base text-foreground-subtle"
      >
        <div className="flex size-4 shrink-0 items-center justify-center">
          <LoaderIcon aria-hidden="true" className="size-4 animate-spin text-foreground-subtle" />
        </div>
        <Progress
          aria-label={intl.formatMessage({ id: "chat.modelWait.promptProgressLabel" })}
          value={(processed / progress.total) * 100}
          className="w-32 shrink-0"
        />
        <span className="truncate tabular-nums">{label}</span>
      </div>
    );
  }
  if (elapsedMs === null) return <ChatLoading loading size="sm" {...props} />;

  const label = intl.formatMessage(
    { id: "chat.modelWait.processingPrompt" },
    { duration: formatConversationWorkDuration(elapsedMs, intl, locale) ?? "" },
  );
  const announcement = intl
    .formatMessage({ id: "chat.modelWait.processingPrompt" }, { duration: "" })
    .trim();

  return (
    <div
      {...props}
      data-orvlet-chat-loading-animate="true"
      data-orvlet-model-wait="true"
      role="status"
      className="flex min-w-0 items-center gap-2 text-ui-base text-foreground-subtle"
    >
      <div className="flex size-4 shrink-0 items-center justify-center">
        <LoaderIcon aria-hidden="true" className="size-4 animate-spin text-foreground-subtle" />
      </div>
      {/* The counter changes every second; assistive technology hears the stable text once. */}
      <span aria-hidden="true" className="truncate tabular-nums">
        {label}
      </span>
      <span className="sr-only">{announcement}</span>
    </div>
  );
}
