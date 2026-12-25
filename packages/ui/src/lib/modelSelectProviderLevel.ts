import type { ModelSelectGroup } from "@/ModelConfigSelect.js";

/**
 * Whether the model menu nests models under provider submenus. With a single plain provider the
 * submenu is only an extra click, so its models are listed directly in the top-level menu. A lone
 * group that carries its own header (connection options, a label badge, or inline items) keeps it.
 */
export function shouldShowModelProviderLevel(
  modelGroups: readonly (Pick<
    ModelSelectGroup,
    "connectionOptions" | "directItems" | "labelBadge"
  > & { items?: readonly unknown[] })[],
): boolean {
  if (modelGroups.length === 0) return false;
  const totalItems = modelGroups.reduce((sum, group) => sum + (group.items?.length ?? 0), 0);
  // With a handful of models, provider submenus add a click without saving space. Keep the
  // full catalog visible under provider headings; larger catalogs keep the submenu.
  if (totalItems > 0 && totalItems <= 6) return false;
  if (
    modelGroups.some(
      (group) =>
        Boolean(group.directItems) ||
        (group.connectionOptions?.length ?? 0) > 0 ||
        Boolean(group.labelBadge?.trim()),
    )
  ) {
    return true;
  }
  if (modelGroups.length > 1) return true;
  return false;
}
