// The file tree's icon from the active installed file icon theme (specs/cross-editor-compatibility.md,
// "File icon themes"), or null to use Orvlet's built-in icon.
import { useMemo } from "react";
import { languageIdForFileName, resolveThemeFileIcon, type LanguageFileClaim } from "@orvlet/shared/editor-addons";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOrvletStoreWithDefault } from "@/store/StoreProvider.js";
import { resolveTheme } from "@/useTheme.js";
import { useEditorAddons } from "./editorAddonsClient.js";

export function useThemedFileTreeIcon(name: string, kind: "file" | "directory", expanded: boolean): string | null {
  const service = useOptionalBaseWorkspaceServices()?.pluginManagementService ?? null;
  const { list, iconTheme } = useEditorAddons(service);
  const theme = useOrvletStoreWithDefault((state) => state.theme, "system");
  const claims = useMemo<LanguageFileClaim[]>(
    () =>
      (list?.addons ?? []).flatMap((addon) =>
        addon.kind === "grammar" && addon.languageId
          ? [{ languageId: addon.languageId, extensions: addon.extensions ?? [], filenames: addon.filenames ?? [] }]
          : [],
      ),
    [list],
  );
  return useMemo(() => {
    if (!iconTheme) return null;
    const languageId = kind === "file" ? languageIdForFileName(name, claims) : undefined;
    return (
      resolveThemeFileIcon(iconTheme, {
        name,
        kind,
        expanded,
        light: resolveTheme(theme) === "light",
        ...(languageId ? { languageId } : {}),
      }) ?? null
    );
  }, [claims, expanded, iconTheme, kind, name, theme]);
}
