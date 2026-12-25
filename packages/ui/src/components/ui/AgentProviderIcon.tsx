import { useId } from "react";
import { Bot } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { AgentMonochromeIcon } from "@/components/ui/AgentMonochromeIcon.js";
import { BrandMonogram } from "@/components/ui/BrandMonogram.js";
import { resolveAgentProviderMark } from "@/components/ui/agentProviderMarks.js";
import { useOrvletStoreWithDefault } from "@/store/StoreProvider.js";
import { resolveTheme } from "@/useTheme.js";

/**
 * The brand mark of an agent provider (specs/external-agents.md, "Provider icons"): the same marks
 * the T3 provider menu draws, resolved from Orvlet's agent ids. Decorative only — the agent's name
 * in the surrounding row is the accessible label — and never fetched: the paths ship in the bundle.
 * An agent whose mark has no recorded source (Antigravity) draws a neutral monogram, and an agent
 * with no mark at all keeps a generic icon rather than borrowing a wrong brand.
 */
export function AgentProviderIcon({
  agentId,
  className,
  surface = "auto",
}: {
  /** Any agent id Orvlet reports (external agent, terminal agent, launcher or registry id). */
  agentId: string | null | undefined;
  className?: string;
  /** Set `"light"` when rendered inside a fixed white icon tile so dark-theme marks stay legible. */
  surface?: "auto" | "light";
}) {
  const theme = useOrvletStoreWithDefault((state) => state.theme, "orvlet-dark");
  const gradientId = useId();
  const shape = cn("size-4 shrink-0", className);
  const resolved = resolveAgentProviderMark(agentId);

  if (resolved.kind === "orvlet") {
    return <AgentMonochromeIcon className={cn(shape, surface === "light" ? "text-[#111827]" : undefined)} />;
  }
  if (resolved.kind === "fallback") {
    return <Bot className={cn(shape, surface === "light" ? "text-[#334155]" : undefined)} aria-hidden="true" />;
  }
  if (resolved.kind === "monogram") {
    return <BrandMonogram name={resolved.name} className={shape} />;
  }

  const dark = surface === "light" ? false : resolveTheme(theme) !== "light";
  const { mark } = resolved;
  return (
    <svg viewBox={mark.viewBox} className={shape} aria-hidden="true" focusable="false">
      {mark.paths.some((path) => path.gradient) ? (
        <defs>
          {mark.paths.map((path, index) =>
            path.gradient ? (
              <linearGradient
                key={index}
                id={`${gradientId}-${index}`}
                x1={path.gradient.x1}
                y1={path.gradient.y1}
                x2={path.gradient.x2}
                y2={path.gradient.y2}
                gradientUnits="userSpaceOnUse"
              >
                {path.gradient.stops.map((stop) => (
                  <stop key={stop.offset} offset={stop.offset} stopColor={stop.color} />
                ))}
              </linearGradient>
            ) : null,
          )}
        </defs>
      ) : null}
      {mark.paths.map((path, index) => (
        <path
          key={index}
          d={path.d}
          fillRule={path.fillRule}
          fill={
            path.gradient
              ? `url(#${gradientId}-${index})`
              : path.fill
                ? dark
                  ? path.fill.dark
                  : path.fill.light
                : dark
                  ? mark.fill.dark
                  : mark.fill.light
          }
        />
      ))}
    </svg>
  );
}
