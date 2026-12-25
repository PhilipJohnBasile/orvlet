import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { TriangleAlertIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { requestModelLibraryTab } from "@/settings/model-library/modelLibraryTabRequest.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";

/** True when the engine report says the Orvlet Engine is simply not part of this build (an optional capability). */
export function isEngineMissingFromBuild(detail: string | null | undefined): boolean {
  return Boolean(detail && /does not include the Orvlet Engine|not included in this build/iu.test(detail));
}

/** Plain text for an engine report: no Markdown backticks reach the interface. */
export function plainEngineText(text: string): string {
  return text.replaceAll("`", "");
}

/**
 * Formats an unavailable-engine report cleanly for the current shell so users running the native
 * OrvletMac desktop shell are never told the engine requires "the Orvlet desktop app on this Mac".
 */
export function formatEngineUnavailableText(
  detail: string | null | undefined,
  options?: { isNativeMacShell?: boolean },
): string {
  const plain = plainEngineText(detail ?? "Not included in this build.");
  if (
    options?.isNativeMacShell &&
    /runs only in the Orvlet desktop app on this Mac/iu.test(plain)
  ) {
    return "The built-in Orvlet Engine is not included in the native OrvletMac shell. Connect Ollama, LM Studio, or a cloud model provider instead.";
  }
  return plain;
}

export interface OptionalEngineNoticeContextValue {
  /** The Models-group page key that owns the optional-engine notice for this visit, or null if unclaimed. */
  readonly owner: string | null;
  /** Claims ownership for `pageKey` if unclaimed (invoked from an effect, never during render). */
  readonly claim: (pageKey: string) => void;
}

const OptionalEngineNoticeContext = createContext<OptionalEngineNoticeContextValue | null>(null);

/**
 * Owns optional-engine warning deduplication for one visit to the Models page group
 * (DESIGN.md "Shell and pages"): the first Models page that renders the notice keeps it for
 * the rest of that visit, every other page in the group stays quiet, and leaving the group resets it.
 */
export function OptionalEngineNoticeProvider({
  active,
  children,
}: {
  /** True while the user is inside the Models page group; false resets ownership. */
  active: boolean;
  children: ReactNode;
}) {
  const [owner, setOwner] = useState<string | null>(null);
  useEffect(() => {
    if (!active) setOwner(null);
  }, [active]);
  const claim = useCallback((pageKey: string) => {
    setOwner((current) => current ?? pageKey);
  }, []);
  const value = useMemo<OptionalEngineNoticeContextValue>(
    () => ({ owner: active ? owner : null, claim }),
    [active, owner, claim],
  );
  return (
    <OptionalEngineNoticeContext.Provider value={value}>
      {children}
    </OptionalEngineNoticeContext.Provider>
  );
}

/**
 * Pure hook reporting whether `pageKey` should show the optional-engine warning.
 * Claims ownership in an effect after mount; standalone renders without a provider always show it.
 */
export function useOptionalEngineNotice(pageKey: string, needed: boolean): boolean {
  const ctx = useContext(OptionalEngineNoticeContext);
  const owner = ctx?.owner;
  const claim = ctx?.claim;
  useEffect(() => {
    if (needed && claim && owner === null) {
      claim(pageKey);
    }
  }, [claim, needed, owner, pageKey]);
  if (!needed) return false;
  if (!ctx) return true;
  return owner === null || owner === pageKey;
}

/**
 * One warning row for the optional engine (DESIGN.md "Shell and pages"): the warning token, not red, nothing failed. The note is
 * short; the action opens Model library → Engine builds, where a build is made or chosen. The build command is
 * documentation, never printed in the interface.
 */
export function OptionalEngineNotice({
  action = true,
  onAction,
  className,
}: {
  /** False where the page is already Engine builds. */
  action?: boolean;
  onAction?: () => void;
  className?: string;
}) {
  const open =
    onAction ??
    (() => {
      requestModelLibraryTab("engine-builds");
      setPendingSettingsSectionIntent("modelEngine");
    });
  return (
    <div
      role="status"
      data-testid="engine-optional-notice"
      className={`flex flex-wrap items-center gap-3 rounded-xl border border-warning/72 bg-[color-mix(in_srgb,var(--color-card)_92%,var(--color-warning)_8%)] px-3.5 py-2.5 dark:border-warning/60 dark:bg-[color-mix(in_srgb,var(--color-card)_84%,var(--color-warning)_16%)] ${className ?? ""}`}
    >
      <TriangleAlertIcon className="size-4 shrink-0 text-warning" aria-hidden="true" />
      <p className="min-w-0 flex-1 text-ui-sm text-foreground">
        The Orvlet Engine is not part of this build. Local MLX and GGUF models need it.
      </p>
      {action ? (
        <Button type="button" size="sm" variant="outline" data-testid="engine-optional-notice-action" onClick={open}>
          See engine builds
        </Button>
      ) : null}
    </div>
  );
}
