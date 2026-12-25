// Generic status dot: the tone sets the color, and it spins as a loading indicator. Reused across multiple status indicators on settings pages.
// (McpServerList connections, Computer Use ...permissions / Helper operations), unified round dot style and color, avoiding rewrites everywhere.
import { CircleIcon, Loader2Icon } from "lucide-react";

export type StatusDotTone = "green" | "amber" | "red" | "muted" | "subtle";

const TONE_CLASS: Record<StatusDotTone, string> = {
  green: "text-success",
  amber: "text-warning",
  red: "text-destructive",
  muted: "text-foreground-subtle",
  subtle: "text-foreground-subtle",
};

export function StatusDot({ tone, spinning }: { tone: StatusDotTone; spinning?: boolean }) {
  const color = TONE_CLASS[tone];
  if (spinning) {
    return <Loader2Icon className={`size-3 animate-spin ${color}`} />;
  }
  return <CircleIcon className={`size-2 fill-current ${color}`} />;
}
