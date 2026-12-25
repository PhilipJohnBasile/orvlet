/**
 * Draft header: one calm sentence-case heading above the composer while no task is open.
 * It uses the ordinary interface type (`text-ui-xl font-semibold`, system sans), with no app icon, kicker line or
 * display face (DESIGN.md "Typography"). The phone remote reuses the same component.
 */
import { cn } from "@/components/lib/utils.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useIsOfficeMode } from "@/hooks/useInterfaceMode.js";

export function ConversationDraftEmptyState({ className }: { className?: string }) {
  const { intl } = useOrvletIntl();
  const isOfficeMode = useIsOfficeMode();
  const heading = intl.formatMessage({
    id: isOfficeMode ? "chat.empty.greeting.office" : "chat.empty.greeting.default",
  });

  return (
    <div className={cn("mb-8 flex w-full max-w-3xl justify-center px-4", className)}>
      {/* The page's level-one heading while no task is open (specs/keyboard-navigation.md). */}
      <h1
        data-v4-draft-greeting="true"
        className="text-balance text-center text-ui-xl font-semibold text-foreground"
      >
        {heading}
      </h1>
    </div>
  );
}
