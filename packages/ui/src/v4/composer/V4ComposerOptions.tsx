/**
 * Composer "Options" overflow (specs/composer-controls.md, "Control grouping"): one labelled
 * button in the primary row opening a popover with every composer control outside the primary
 * set, each in a labelled row. Presentation only: the controls keep their own owners, command
 * paths, test ids and menus. The popover content stays mounted while closed (forceMount +
 * hidden) so mount-dependent controls (folder-model rules, the skills watcher) keep working
 * exactly as before; closing only hides them. Like the other composer menus, dismissal returns
 * focus to the editor of the same composer and never touches the draft.
 */
import { createContext, memo, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDownIcon, SlidersHorizontalIcon } from "lucide-react";
import { TID_V4_COMPOSER_INPUT } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { cn } from "@/components/lib/utils.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";

/**
 * Closes the Options popover from a row whose action takes its own row away (Live voice: while voice mode
 * runs its button moves to the primary row). Closing returns focus to the composer's editor
 * (`onCloseAutoFocus`), so keyboard focus never drops to the page with the removed row. Null outside Options.
 */
const ComposerOptionsDismissContext = createContext<(() => void) | null>(null);

export function useComposerOptionsDismiss(): (() => void) | null {
  return useContext(ComposerOptionsDismissContext);
}

/** One labelled group of Options rows; a group with no visible rows renders nothing. */
export function ComposerOptionsSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section
      aria-label={title}
      className="hidden flex-col gap-0.5 has-[.composer-options-slot:not(:empty)]:flex [&:not(:first-child)]:border-t [&:not(:first-child)]:border-border/70 [&:not(:first-child)]:pt-2"
    >
      <div className="px-2 pb-1 pt-0.5 text-ui-xs font-medium text-foreground-subtlest">
        {title}
      </div>
      {children}
    </section>
  );
}

/**
 * Slot classes for a row whose control is a composer-toolbar variant (the inline context meter):
 * the Options panel is portaled outside the composer container, so the variant's
 * `@md/composer` / `@xl/composer` reveal never fires there; these classes reveal it instead.
 */
export const COMPOSER_OPTIONS_TOOLBAR_VARIANT_SLOT =
  "[&>[data-testid=composer-context-usage-bar]]:inline-flex [&_[role=progressbar]]:block [&_[role=progressbar]]:w-7";

/** One labelled row of the Options popover; hidden while its control renders nothing. */
export function ComposerOptionsRow({
  label,
  detail,
  slotClassName,
  children,
}: {
  label: string;
  detail?: string;
  slotClassName?: string;
  children: ReactNode;
}) {
  return (
    <div className="hidden min-h-8.5 items-center justify-between gap-3 rounded-lg px-2 py-1 transition-colors has-[>.composer-options-slot:not(:empty)]:flex hover:bg-menu-hover">
      <span className="min-w-0 truncate text-ui-base text-foreground">{label}</span>
      {detail ? (
        <span
          className="ml-auto max-w-32 shrink-0 truncate rounded-md bg-surface px-1.5 py-0.5 text-ui-xs font-medium text-foreground-subtle"
          data-composer-options-detail
        >
          {detail}
        </span>
      ) : null}
      <span className={cn("composer-options-slot flex shrink-0 items-center justify-end gap-1", slotClassName)}>
        {children}
      </span>
    </div>
  );
}

function V4ComposerOptionsImpl({
  disabled,
  children,
}: {
  disabled?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [hintOpen, setHintOpen] = useState(false);
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  // The panel stays mounted while closed (forceMount), so Radix's close auto-focus does not run on every close;
  // the dismiss paths move focus to this composer's editor themselves before the panel hides.
  const focusEditor = useMemo(
    () => () =>
      anchorRef.current
        ?.closest(".chat-composer-region")
        ?.querySelector<HTMLElement>(`[data-testid="${TID_V4_COMPOSER_INPUT}"]`)
        ?.focus(),
    [],
  );
  const dismiss = useMemo(
    () => () => {
      focusEditor();
      setOpen(false);
    },
    [focusEditor],
  );
  return (
    <span ref={anchorRef} className="inline-flex">
      <Popover open={open} onOpenChange={setOpen}>
        {/* Like the model picker: the trigger hint is suppressed while the popover is open so
            Escape dismisses the popover on its first press, not the hint. */}
        <ControlHintTooltip title="More composer options" open={!open && hintOpen} onOpenChange={setHintOpen}>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="default"
              disabled={disabled}
              data-testid="v4-composer-options"
              aria-label="Options"
              className="size-7 justify-center gap-1 rounded-lg p-0 text-ui-sm text-foreground-subtle hover:text-foreground @lg/composer:w-fit @lg/composer:px-1.5 @lg/composer:py-1"
            >
              <SlidersHorizontalIcon className="size-3.5 shrink-0" aria-hidden />
              <span className="hidden whitespace-nowrap @lg/composer:inline">Options</span>
              <ChevronDownIcon className="hidden size-3.5 shrink-0 @xl/composer:block" aria-hidden />
            </Button>
          </PopoverTrigger>
        </ControlHintTooltip>
        <PopoverContent
          forceMount
          align="end"
          side="top"
          sideOffset={6}
          collisionPadding={8}
          tabIndex={-1}
          data-testid="v4-composer-options-panel"
          data-composer-options=""
          // The panel never runs past the window: its height is capped by the room Radix reports
          // between the trigger and the collision boundary, and the rows scroll inside it (the
          // focused panel scrolls with arrow keys; Tab scrolls each row into view).
          className={cn(
            "max-h-[min(70vh,var(--radix-popover-content-available-height,70vh))] w-80 gap-0 overflow-y-auto overscroll-contain p-2 outline-none",
            !open && "hidden",
          )}
          onOpenAutoFocus={(event) => {
            // Focus the panel itself instead of the first row button so opening Options never
            // triggers a stray ControlHintTooltip behind the popover, while keeping Escape active.
            event.preventDefault();
            (event.currentTarget as HTMLElement | null)?.focus({ preventScroll: true });
          }}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            // This force-mounted layer is registered below later layers, so Radix does not
            // dismiss it on Escape (its onEscapeKeyDown only fires for the highest layer).
            // Dismiss here unless the Escape came from a nested open layer (a row's own menu,
            // select or popover), which dismisses itself first.
            const panelId = anchorRef.current
              ?.querySelector('[data-testid="v4-composer-options"]')
              ?.getAttribute("aria-controls");
            const innermostLayer =
              event.target instanceof Element
                ? event.target.closest(
                    '[role="menu"],[role="listbox"],[data-slot="popover-content"],[data-slot="dialog-content"],[data-slot="select-content"]',
                  )
                : null;
            if (innermostLayer && innermostLayer.id !== panelId) return;
            event.preventDefault();
            event.stopPropagation();
            dismiss();
          }}
          onCloseAutoFocus={(event) => {
            // Like the other composer menus: dismissal (Escape included) lands back in the
            // editor of this composer, never on the Options trigger.
            event.preventDefault();
            focusEditor();
          }}
        >
          <div className="mb-1.5 flex items-baseline justify-between border-b border-border/70 px-2 pb-2 pt-0.5">
            <span className="text-ui-base font-medium text-foreground">Task options</span>
            <span className="text-ui-xs text-foreground-subtlest">Current conversation</span>
          </div>
          <ComposerOptionsDismissContext.Provider value={dismiss}>
            <div className="flex flex-col gap-2">{children}</div>
          </ComposerOptionsDismissContext.Provider>
        </PopoverContent>
      </Popover>
    </span>
  );
}

export const V4ComposerOptions = memo(V4ComposerOptionsImpl);
