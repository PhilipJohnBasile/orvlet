import type { ReactNode } from "react";
import { PluginIcon } from "@/components/PluginIcon.js";
import type { StorePluginItem } from "@/settings/pluginStoreListing.js";

/**
 * Store headline: listing.icon (https only) takes priority; on load failure or fallback it drops down to
 * neutral `bg-surface` block symbols in a rounded-square container, avoiding too many decorative colors for non-graphic plugins,
 * and matching the outer shape of real icons to prevent a circular/square visual jump when the image fails to load.
 * In the design the icon resource is only the graphic itself; the outer container is responsible for the theme background; for the whole image
 * dark:invert inverts Android Green and other brand colors, so the resource here keeps its original color.
 */
export function PluginStoreAvatar({
  item,
  className,
  iconClassName,
  fallbackIcon,
}: {
  item: Pick<StorePluginItem, "name" | "listing"> & Partial<Pick<StorePluginItem, "id">>;
  className?: string;
  iconClassName?: string;
  fallbackIcon?: ReactNode;
}) {
  return (
    <PluginIcon
      src={item.listing?.icon}
      pluginId={item.id}
      className={className}
      iconClassName={iconClassName}
      fallbackIcon={fallbackIcon}
    />
  );
}
