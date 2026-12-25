import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { AppSettings, IPlatformService } from "@orvlet/shared";
import { conversationRowSchema, type ConversationRow } from "../../packages/shared/src/orvlet-protocol-v4/index.js";
import { ServiceProvider } from "../../packages/ui/src/hooks/useServices.js";
import { PlatformProvider } from "../../packages/ui/src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../../packages/ui/src/i18n/IntlProvider.js";
import { TabStoreProvider } from "../../packages/ui/src/store/TabStoreProvider.js";
import { TooltipProvider } from "../../packages/ui/src/components/ui/tooltip.js";
import { AppearancePreferencesGroup } from "../../packages/ui/src/settings/AppearancePreferencesGroup.js";
import { ConversationTurnGroup } from "../../packages/ui/src/v4/ConversationTurnGroup.js";
import { buildConversationTurnRenderUnits } from "../../packages/ui/src/v4/conversationTurnRenderUnits.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "../../packages/ui/src/lib/codePreviewSettings.js";
import { useSettings } from "../../packages/ui/src/hooks/useSettingService.js";
declare global { interface Window { messageTimesFixture: { get(): Promise<AppSettings>; update(patch: unknown): Promise<void>; rows(): Promise<unknown[]> } } }
const services = { settingService: { get: window.messageTimesFixture.get, update: window.messageTimesFixture.update } } as IServiceAccessor;
function Fixture() {
  const { settings } = useSettings();
  const [rows, setRows] = useState<ConversationRow[]>([]);
  useEffect(() => { void window.messageTimesFixture.rows().then((values) => setRows(values.map((value) => conversationRowSchema.parse(value)))); }, []);
  const units = buildConversationTurnRenderUnits(rows);
  return <main data-ready={String(Boolean(settings) && units.length > 0)}>
    <h1>Message timestamps · isolated Electron acceptance</h1>
    <AppearancePreferencesGroup />
    <div id="conversation">{units.map((unit) => <div key={unit.key} data-fixture-turn={unit.turnId}>
      <ConversationTurnGroup unit={unit} context={{ workspacePath: "/fixture/timestamps", sessionId: "s", theme: "dark", codePreviewSettings: DEFAULT_CODE_PREVIEW_SETTINGS }} />
    </div>)}</div>
  </main>;
}
createRoot(document.getElementById("root")!).render(<OrvletIntlProvider><ServiceProvider services={services}><PlatformProvider platform={{} as IPlatformService}><TabStoreProvider><TooltipProvider><Fixture /></TooltipProvider></TabStoreProvider></PlatformProvider></ServiceProvider></OrvletIntlProvider>);
