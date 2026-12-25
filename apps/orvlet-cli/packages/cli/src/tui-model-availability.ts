import { getOrvletCopy } from "@orvlet/i18n";
import type { CommandCenterApp } from "./command-center.js";

export function modelSetupRequiredResponse(locale?: string): string {
  const copy = getOrvletCopy(locale).tui.modelSetupRequired;
  return [copy.message, copy.help].join("\n");
}

/** Read the user-configured model registry; no product account or subscription is queried. */
export function createTuiModelAvailabilityChecker(
  getApp: () => Promise<CommandCenterApp>,
): () => Promise<boolean> {
  return async () => {
    const app = await getApp();
    return ((await app.listModels?.()) ?? []).some((model) => !model.disabledReason);
  };
}
