// The composer's pinned-context row (specs/composer-context-pins.md, ledger row 1169): one chip per pin
// with the destination it re-resolves to, plus the two pins that need no editor (diagnostics and the
// latest test log). A symbol pin is created from the editor's Pin symbol action.
import { PinIcon, StethoscopeIcon, TestTubeIcon, XIcon } from "lucide-react";
import type { TestRunSnapshot } from "@orvlet/shared/debug-workbench";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { cn } from "@/components/lib/utils.js";
import { contextPinLabel, type ContextPin } from "./contextPins.js";

interface ContextPinBarProps {
  workspacePath: string;
  pins: readonly ContextPin[];
  /** The workspace's latest test run; it makes a test-log pin possible. */
  testRun: TestRunSnapshot | null;
  disabled?: boolean;
  onPinDiagnostics(): void;
  onPinTestLog(): void;
  onRemove(pinId: string): void;
}

function pinDetail(pin: ContextPin, workspacePath: string): string {
  if (pin.kind === "symbol") {
    const path = pin.path.startsWith(`${workspacePath}/`) ? pin.path.slice(workspacePath.length + 1) : pin.path;
    return `${path}:${pin.fromLine}-${pin.toLine}`;
  }
  if (pin.kind === "diagnostics") return pin.path ? "this file" : "this workspace";
  return pin.command.length > 48 ? `${pin.command.slice(0, 47)}…` : pin.command;
}

export function ContextPinBar({ workspacePath, pins, testRun, disabled = false, onPinDiagnostics, onPinTestLog, onRemove }: ContextPinBarProps) {
  const { intl } = useOrvletIntl();
  const diagnosticsPinned = pins.some((pin) => pin.kind === "diagnostics" && !pin.path);
  const testLogPinned = testRun ? pins.some((pin) => pin.kind === "testLog" && pin.command === testRun.command) : false;
  // No floating pin affordances on an empty workspace: the + menu owns the first pin, and this
  // bar appears once there is a chip to show or remove.
  if (pins.length === 0) return null;
  return (
    <div data-testid="context-pin-bar" className="mx-auto mb-1 flex w-full max-w-3xl flex-wrap items-center gap-1 px-2 text-ui-sm">
      {pins.length > 0 ? (
        <span className="flex items-center gap-1 pr-1 text-foreground-subtle">
          <PinIcon className="size-3" aria-hidden />
          {intl.formatMessage({ id: "composerPins.label" })}
        </span>
      ) : null}
      {pins.map((pin) => (
        <span
          key={pin.id}
          data-testid={`context-pin-${pin.kind}`}
          className={cn(
            "inline-flex max-w-72 items-center gap-1 rounded-full border border-border bg-surface-hover/60 px-2 py-0.5",
            "text-foreground",
          )}
          title={`${contextPinLabel(pin)} · ${pinDetail(pin, workspacePath)}`}
        >
          <span className="truncate">{contextPinLabel(pin)}</span>
          <span className="truncate text-foreground-subtle">{pinDetail(pin, workspacePath)}</span>
          <button
            type="button"
            aria-label={intl.formatMessage({ id: "composerPins.remove" }, { label: contextPinLabel(pin) })}
            data-testid={`context-pin-remove-${pin.kind}`}
            disabled={disabled}
            className="rounded-full p-0.5 text-foreground-subtle hover:bg-surface-hover hover:text-foreground"
            onClick={() => onRemove(pin.id)}
          >
            <XIcon className="size-3" aria-hidden />
          </button>
        </span>
      ))}
      <Button
        type="button"
        size="xs"
        variant="ghost"
        data-testid="context-pin-add-diagnostics"
        className="h-5 gap-1 px-1.5 text-ui-sm text-foreground-subtle hover:text-foreground disabled:text-foreground-subtlest disabled:opacity-100"
        disabled={disabled || diagnosticsPinned}
        onClick={onPinDiagnostics}
      >
        <StethoscopeIcon className="size-3" aria-hidden />
        {intl.formatMessage({ id: "composerPins.pinDiagnostics" })}
      </Button>
      {testRun ? (
      <Button
        type="button"
        size="xs"
        variant="ghost"
        data-testid="context-pin-add-test-log"
        className="h-5 gap-1 px-1.5 text-ui-sm text-foreground-subtle hover:text-foreground disabled:text-foreground-subtlest disabled:opacity-100"
        disabled={disabled || !testRun || testLogPinned}
        title={testRun.command}
        onClick={onPinTestLog}
      >
        <TestTubeIcon className="size-3" aria-hidden />
        {intl.formatMessage({ id: "composerPins.pinTestLog" })}
      </Button>
      ) : null}
    </div>
  );
}
