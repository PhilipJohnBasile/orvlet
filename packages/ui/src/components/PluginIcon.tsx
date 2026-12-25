import { useState, type ReactNode } from "react";
import { Blocks, FileText, GitBranch, Globe, Terminal } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { resolvePluginIconSource } from "@/lib/pluginIconSource.js";

function DefaultPluginGlyph({ pluginId, className }: { pluginId?: string; className?: string }) {
  const id = (pluginId ?? "").toLowerCase();
  if (id.includes("browser") || id.includes("web") || id.includes("playwright")) {
    return <Globe className={cn("size-4", className)} />;
  }
  if (id.includes("codex") || id.includes("cli") || id.includes("terminal") || id.includes("shell")) {
    return <Terminal className={cn("size-4", className)} />;
  }
  if (id.includes("git") || id.includes("github") || id.includes("pr")) {
    return <GitBranch className={cn("size-4", className)} />;
  }
  if (id.includes("doc") || id.includes("note") || id.includes("wiki") || id.includes("markdown")) {
    return <FileText className={cn("size-4", className)} />;
  }
  return <Blocks className={cn("size-4", className)} />;
}

/** Plugin Original icons; support official built-in icons and HTTPS, When missing or failing, use the calling side bottom, default return semantic icon. */
export function PluginIcon({
  src,
  pluginId,
  className,
  iconClassName,
  fallbackIcon,
}: {
  src?: string;
  pluginId?: string;
  className?: string;
  iconClassName?: string;
  fallbackIcon?: ReactNode;
}) {
  const [imageFailed, setImageFailed] = useState(false);
  const resolvedSrc = resolvePluginIconSource(pluginId, src);
  const showImage = Boolean(resolvedSrc) && !imageFailed;
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex shrink-0 select-none items-center justify-center rounded-lg border border-border/75 bg-surface",
        !showImage && "text-foreground-subtle",
        className,
      )}
    >
      {showImage ? (
        <img
          src={resolvedSrc}
          alt=""
          draggable={false}
          className="h-2/3 w-2/3 object-contain"
          onError={() => setImageFailed(true)}
        />
      ) : fallbackIcon ? (
        fallbackIcon
      ) : (
        <DefaultPluginGlyph pluginId={pluginId} className={iconClassName} />
      )}
    </span>
  );
}
