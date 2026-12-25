import { cn } from "@/components/lib/utils.js";
import { OrvletLogo } from "@/components/ui/OrvletLogo.js";

/**
 * Monochrome icon for the Orvlet agent. It is the Orvlet mark drawn in `currentColor`, so callers pick the tone with a
 * text color class and it follows the light and dark themes without bitmap filters.
 */
export function AgentMonochromeIcon({ className }: { className?: string }) {
  return <OrvletLogo className={cn("shrink-0", className)} />;
}
