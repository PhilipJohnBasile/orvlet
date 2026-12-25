// Shared pieces of the approval keyboard arming guard (specs/tool-approvals.md, "Keyboard arming
// after focus changes"): the paused hint with a polite live region, and a wrapper for surfaces that
// have no container of their own to guard.
import { useRef, type HTMLAttributes, type ReactNode } from "react";
import { cn } from "@/components/lib/utils.js";
import { useApprovalKeyboardArming } from "@/hooks/useApprovalKeyboardArming.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

/**
 * "Keys are paused for a moment." while disarmed, announced politely. The line keeps its height when
 * armed so the surface does not move.
 */
export function ApprovalKeysPausedHint({ paused, className }: { paused: boolean; className?: string }) {
  const { intl } = useOrvletIntl();
  return (
    <p
      role="status"
      aria-live="polite"
      data-testid="approval-keys-paused-hint"
      className={cn("min-h-4 text-ui-sm leading-4 text-foreground-subtle", className)}
    >
      {paused ? intl.formatMessage({ id: "chat.permission.keyboardPaused" }) : null}
    </p>
  );
}

/** A guarded block: answer keys inside wait for the arming delay; clicks are immediate. */
export function ApprovalKeyGuard({
  resetKey,
  className,
  hintClassName,
  children,
  ...rest
}: { resetKey: unknown; hintClassName?: string; children: ReactNode } & HTMLAttributes<HTMLDivElement>) {
  const ref = useRef<HTMLDivElement | null>(null);
  const { armed, keysState } = useApprovalKeyboardArming(ref, resetKey);
  return (
    <div
      {...rest}
      ref={ref}
      data-approval-keys={keysState}
      className={cn("transition-opacity duration-150", !armed && "opacity-80", className)}
    >
      {children}
      <ApprovalKeysPausedHint paused={!armed} className={hintClassName} />
    </div>
  );
}
