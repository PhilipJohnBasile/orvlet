// Wiring of the import panel's Open VSX review (specs/cross-editor-compatibility.md, "Open VSX
// declarative add-ons"): the review context (existing clips, effective shortcuts, installed
// add-ons, Tree-sitter extensions) and installing checked add-ons through the Host's editor
// add-on store, then refreshing this window's view of it.
import { useCallback } from "react";
import type { CrossEditorImportItem } from "@orvlet/shared/cross-editor-import";
import type { OpenVsxReviewOptions } from "@orvlet/shared/cross-editor-open-vsx-review";
import { applyEditorAddonList, refreshEditorAddons, type EditorAddonsService } from "@/editor-addons/editorAddonsClient.js";
import { treeSitterExtensions } from "@/file-editor/codemirror/treeSitterLanguages.js";
import { logger } from "@/logger.js";
import { resolveEffectiveShortcutBindings } from "@/shortcuts/bindings.js";
import type { CrossEditorApplyOutcome } from "./CrossEditorImportItemList.js";

export function useOpenVsxImportActions({
  addonService,
  listClipTitles,
  shortcutBindings,
}: {
  addonService: EditorAddonsService | null;
  listClipTitles: () => Promise<string[]>;
  shortcutBindings: Record<string, readonly string[]> | undefined;
}) {
  const loadReviewContext = useCallback(async (): Promise<OpenVsxReviewOptions> => {
    const installed = addonService?.listEditorAddons ? await addonService.listEditorAddons() : { addons: [] };
    return {
      existingClipTitles: await listClipTitles(),
      effectiveBindings: resolveEffectiveShortcutBindings(shortcutBindings as Parameters<typeof resolveEffectiveShortcutBindings>[0]),
      installedAddonIds: installed.addons.map((addon) => addon.id),
      treeSitterExtensions: treeSitterExtensions(),
    };
  }, [addonService, listClipTitles, shortcutBindings]);

  const onInstallAddons = useCallback(
    async (items: CrossEditorImportItem[]) => {
      const outcomes: Record<string, CrossEditorApplyOutcome> = {};
      const install = addonService?.installEditorAddon;
      for (const item of items) {
        if (!item.addon || !install) {
          outcomes[item.id] = { ok: false, message: "Installing needs this computer's local Host." };
          continue;
        }
        try {
          await install.call(addonService, { addon: item.addon });
          outcomes[item.id] = {
            ok: true,
            message:
              item.addon.kind === "icon-theme"
                ? "Installed. Choose it under Installed editor add-ons → File icons to use it."
                : "Installed. Files it declares now open with this grammar.",
          };
        } catch (installError) {
          logger.warn("[cross-editor-import] could not install an editor add-on", installError);
          outcomes[item.id] = {
            ok: false,
            message: installError instanceof Error ? installError.message : String(installError),
          };
        }
      }
      if (addonService?.listEditorAddons) {
        const list = await addonService.listEditorAddons().catch(() => null);
        if (list) await applyEditorAddonList(addonService, list);
        else await refreshEditorAddons(addonService);
      }
      return outcomes;
    },
    [addonService],
  );

  return { loadReviewContext, onInstallAddons };
}
