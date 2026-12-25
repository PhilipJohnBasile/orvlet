import { CpuIcon, ServerIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import {
  BrandMarkRenderer,
  LOGO_KEY_TO_BRAND_KIND,
  classifyBrandMark,
  resolveBrandMarkKind,
  type ProviderLogoRef,
} from "@/components/ui/modelBrandMarks.js";

export type { ProviderLogoRef };

/** Whether a configured logo key is one Orvlet recognises (including the local CPU mark). */
export function hasBuiltinProviderLogo(logo: ProviderLogoRef | null | undefined): boolean {
  if (logo?.type !== "builtin") return false;
  return logo.key === "local-runtime" || Boolean(LOGO_KEY_TO_BRAND_KIND[logo.key]);
}

export function ProviderLogo({
  logo,
  label,
  templateId,
  className,
}: {
  logo?: ProviderLogoRef | null;
  /** Optional provider display name or id used when no explicit logo key is configured. */
  label?: string | null;
  /** Optional provider template id used to resolve marks for built-in templates without a logo key. */
  templateId?: string | null;
  className?: string;
}) {
  const explicitLabelKind = label ? classifyBrandMark(label) : "generic";
  const kind =
    explicitLabelKind === "fixture" || explicitLabelKind === "orvlet"
      ? explicitLabelKind
      : resolveBrandMarkKind({
          logo,
          label: templateId ?? label,
          providerLabel: label,
          preferProviderLogo: true,
        });

  if (kind === "local") {
    return <CpuIcon className={cn("size-4 shrink-0 text-foreground-subtle", className)} aria-hidden="true" />;
  }
  if (kind === "generic" || kind === "fixture") {
    return <ServerIcon className={cn("size-4 shrink-0 text-foreground-subtle", className)} aria-hidden="true" />;
  }

  return (
    <span
      data-provider-logo={kind}
      className={cn(
        "inline-flex size-4 shrink-0 items-center justify-center [&_img]:size-full [&_svg]:size-full",
        className,
      )}
    >
      <BrandMarkRenderer kind={kind} logo={logo} fallbackText={label ?? templateId ?? undefined} />
    </span>
  );
}
