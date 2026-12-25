/**
 * Unified marks for model providers, model hubs, runtimes, model families and agents
 * (specs/provider-neutral-models.md, "Brand marks and monograms").
 *
 * Draws the recorded T3 Code agent geometry through `AgentProviderIcon`, generic Lucide icons for
 * local, fixture and placeholder rows, and `BrandMonogram` for everything else. Ships no brand
 * image file and never fetches remote URLs at runtime.
 */
import { Bot, CpuIcon, FolderIcon, ServerIcon, SlidersHorizontal } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { AgentProviderIcon } from "@/components/ui/AgentProviderIcon.js";
import { BrandMonogram, brandMonogramLetters } from "@/components/ui/BrandMonogram.js";
import {
  AGENT_VECTOR_IDS,
  BRAND_MONOGRAM_NAMES,
  LOGO_KEY_TO_BRAND_KIND,
  classifyBrandMark,
  resolveBrandMarkKind,
  type BrandMarkKind,
  type ProviderLogoRef,
} from "./modelBrandCatalog.js";

export {
  LOGO_KEY_TO_BRAND_KIND,
  classifyBrandMark,
  resolveBrandMarkKind,
  type BrandMarkKind,
  type ProviderLogoRef,
};

export function BrandMarkRenderer({
  kind,
  logo,
  fallbackText,
  framed = true,
  className,
  surface = "auto",
}: {
  kind: BrandMarkKind;
  logo?: ProviderLogoRef | null;
  fallbackText?: string;
  framed?: boolean;
  className?: string;
  /** Set `"light"` inside fixed white icon tiles so dark-theme agent marks stay legible. */
  surface?: "auto" | "light";
}) {
  if (kind === "orvlet") {
    return <AgentProviderIcon agentId="orvlet" surface={surface} className={cn("size-full", className)} />;
  }
  if (kind === "fixture") {
    return (
      <ServerIcon
        className={cn("size-full", surface === "light" ? "text-[#334155]" : "text-foreground-subtle", className)}
        aria-hidden="true"
      />
    );
  }
  if (kind === "harness") {
    return (
      <Bot
        className={cn("size-full", surface === "light" ? "text-[#334155]" : "text-foreground-subtle", className)}
        aria-hidden="true"
      />
    );
  }
  if (kind === "placeholder") {
    return (
      <SlidersHorizontal
        className={cn("size-full", surface === "light" ? "text-[#334155]" : "text-foreground-subtle", className)}
        aria-hidden="true"
      />
    );
  }
  if (kind === "local") {
    return (
      <CpuIcon
        className={cn("size-full", surface === "light" ? "text-[#334155]" : "text-foreground-subtle", className)}
        aria-hidden="true"
      />
    );
  }
  if (kind === "folder") {
    return (
      <FolderIcon
        className={cn("size-full", surface === "light" ? "text-[#334155]" : "text-foreground-subtle", className)}
        aria-hidden="true"
      />
    );
  }
  // Recorded agent geometry (Claude, OpenAI, xAI/Grok, OpenCode, Cursor, Kiro, Pi, fx, Muse).
  const agentVectorId = AGENT_VECTOR_IDS[kind];
  if (agentVectorId) {
    return <AgentProviderIcon agentId={agentVectorId} surface={surface} className={cn("size-full", className)} />;
  }

  // Every other kind: a neutral monogram from its plain name. Custom or unrecognized models take
  // one letter from their own label, since a repository-style id has no reliable word boundary.
  const kindName = BRAND_MONOGRAM_NAMES[kind];
  if (kindName) return <BrandMonogram framed={framed} name={kindName} className={className} />;
  return (
    <BrandMonogram framed={framed} letters={brandMonogramLetters(fallbackText ?? logo?.key).slice(0, 1)} className={className} />
  );
}
