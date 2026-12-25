// Small shared pieces of the Session info pane (specs/session-info-panel.md).
import { useEffect, useState, type ReactNode } from "react";
import type { CommandAck } from "@orvlet/shared/orvlet-protocol-v4";
import { Button } from "@/components/ui/button.js";

export const EMPTY: readonly never[] = [];

export function useNow(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [enabled]);
  return now;
}

export function describeRejectedAck(ack: CommandAck): string {
  return ack.message?.trim() || ack.reasonCode || ack.status;
}

export function isMacHost(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac/i.test(navigator.platform || navigator.userAgent || "");
}

export function SmallButton(props: { label: string; onClick: () => void; disabled?: boolean; testId?: string; children: ReactNode; title?: string }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      aria-label={props.label}
      title={props.title ?? props.label}
      disabled={props.disabled}
      data-testid={props.testId}
      onClick={props.onClick}
    >
      {props.children}
    </Button>
  );
}

export function ShowMoreButton({ hidden, expanded, onToggle, testId }: { hidden: number; expanded: boolean; onToggle: () => void; testId: string }) {
  if (!expanded && hidden <= 0) return null;
  return (
    <Button type="button" variant="ghost" size="xs" className="self-start text-foreground-subtle" data-testid={testId} onClick={onToggle}>
      {expanded ? "Show less" : `Show more (${hidden})`}
    </Button>
  );
}
