/**
 * Provider, hub, and model marks used across the model picker, settings, library, and comparisons.
 * Delegates to the unified `modelBrandMarks` catalog so official bundled assets and vector marks
 * stay consistent everywhere without runtime network fetches.
 */
import type { OrvletEngineModelHubSource } from "@orvlet/shared";
import { cn } from "@/components/lib/utils.js";
import {
  BrandMarkRenderer,
  resolveBrandMarkKind,
  type ProviderLogoRef,
} from "@/components/ui/modelBrandMarks.js";

/** One model-family mark. Decorative only; surrounding text remains the accessible label. */
export function ModelMark({
  label,
  providerLabel,
  logo,
  surface = "auto",
  className,
}: {
  label: string;
  providerLabel?: string;
  logo?: ProviderLogoRef | null;
  surface?: "auto" | "light";
  className?: string;
}) {
  const kind = resolveBrandMarkKind({ label, providerLabel, logo });
  const shape = cn(
    "inline-flex size-4 shrink-0 items-center justify-center [&_img]:size-full [&_svg]:size-full",
    className,
  );
  return (
    <span data-model-mark={kind} className={shape}>
      <BrandMarkRenderer kind={kind} logo={logo} fallbackText={label || providerLabel} surface={surface} />
    </span>
  );
}

/** A provider group's mark: prefers the provider's configured brand asset or known brand logo. */
export function ProviderMark({
  logo,
  label,
  surface = "auto",
  className,
}: {
  logo?: ProviderLogoRef | null;
  label: string;
  surface?: "auto" | "light";
  className?: string;
}) {
  const kind = resolveBrandMarkKind({ logo, label, preferProviderLogo: true });
  const shape = cn(
    "inline-flex size-4 shrink-0 items-center justify-center [&_img]:size-full [&_svg]:size-full",
    className,
  );
  return (
    <span data-model-mark={kind} className={shape}>
      <BrandMarkRenderer kind={kind} logo={logo} fallbackText={label} surface={surface} />
    </span>
  );
}

/** Official mark for Hugging Face or ModelScope hub badges and selectors. */
export function HubMark({
  source,
  surface = "auto",
  className,
}: {
  source: OrvletEngineModelHubSource;
  surface?: "auto" | "light";
  className?: string;
}) {
  const kind = source === "modelscope" ? "modelscope" : "huggingface";
  return (
    <span
      data-hub-mark={kind}
      className={cn(
        "inline-flex size-3.5 shrink-0 items-center justify-center [&_img]:size-full [&_svg]:size-full",
        className,
      )}
    >
      <BrandMarkRenderer kind={kind} fallbackText={source} surface={surface} />
    </span>
  );
}

const TILE_SIZES = {
  sm: { box: "size-8 rounded-md p-1.5", icon: "size-5" },
  md: { box: "size-9 rounded-lg p-1.5", icon: "size-6" },
  lg: { box: "size-12 rounded-lg p-2", icon: "size-8" },
} as const;

/**
 * Calm semantic icon tile for Model Library rows, Downloads, and the Browse Inspector Hero,
 * keeping full-color and monochrome official model logos balanced in light and dark mode.
 */
export function ModelBrandTile({
  label,
  providerLabel,
  logo,
  size = "md",
  selected = false,
  className,
}: {
  label: string;
  providerLabel?: string;
  logo?: ProviderLogoRef | null;
  size?: keyof typeof TILE_SIZES;
  selected?: boolean;
  className?: string;
}) {
  const sizing = TILE_SIZES[size];
  const kind = resolveBrandMarkKind({ label, providerLabel, logo });
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center justify-center overflow-hidden border border-border bg-surface [&_img]:rounded-sm",
        selected && "border-border-hover bg-card",
        sizing.box,
        className,
      )}
    >
      <span data-model-mark={kind} className={cn("inline-flex items-center justify-center", sizing.icon)}>
        <BrandMarkRenderer kind={kind} logo={logo} fallbackText={label || providerLabel} framed={false} />
      </span>
    </span>
  );
}
