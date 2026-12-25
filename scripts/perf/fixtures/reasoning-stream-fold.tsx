// Local production rendering for ledger row 3323. No workspace data or network provider is used.
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { OrvletIntlProvider } from "@/i18n/IntlProvider.js";
import { TabStoreProvider } from "@/store/TabStoreProvider.js";
import { ServiceProvider } from "@/hooks/useServices.js";
import { PlatformProvider } from "@/hooks/usePlatform.js";
import { TooltipProvider } from "@/components/ui/tooltip.js";
import { WorkHistoryDefaultOpenContext } from "@/ToolCallBlocks/toolLayoutDefaultOpen.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import { ConversationTurnGroup } from "@/v4/ConversationTurnGroup.js";
import { buildConversationTurnRenderUnits } from "@/v4/conversationTurnRenderUnits.js";
import { buildAssistantWorkRenderItems, foldConsecutiveSummaryGroups } from "@/v4/conversationAssistantWorkItems.js";
import "@/styles.css";

const container = document.getElementById("root")!;
const root = createRoot(container);
const dark = new URLSearchParams(location.search).get("theme") === "dark";
document.documentElement.classList.toggle("dark", dark);
document.documentElement.dataset.theme = dark ? "orvlet-dark" : "orvlet-light";
type ReasoningRow = Extract<Parameters<typeof buildAssistantWorkRenderItems>[0][number], { kind: "reasoning" }>;
const rows: ReasoningRow[] = [];
const platform = {} as React.ComponentProps<typeof PlatformProvider>["platform"];
const services = { settingService: { get: async () => ({}) } } as unknown as React.ComponentProps<typeof ServiceProvider>["services"];
const context: React.ComponentProps<typeof ConversationTurnGroup>["context"] = {
  workspacePath: "/benchmark", sessionId: "bench", logEpoch: "e1", theme: dark ? "dark" : "light",
  codePreviewSettings: DEFAULT_CODE_PREVIEW_SETTINGS, messageStreamShowReasoning: true, reasoningDisplay: "collapsed",
};
let step = 0;

function advance() {
  const phase = step++ % 40;
  const streaming = phase < 20;
  const open = !streaming && phase % 2 === 0;
  if (phase === 0) rows.length = 0;
  if (phase > 0 && phase <= 20) rows[phase - 1] = { ...rows[phase - 1]!, state: "complete" };
  if (streaming) {
    const rowId = phase + 3;
    rows.push({
      kind: "reasoning", rowId, turnId: "bench", createdAt: rowId * 1000, createdAtSeq: rowId,
      text: `Review step ${phase + 1}. Inspect the changed module, its callers and the affected tests.`,
      state: "streaming",
    });
  }
  const items = buildAssistantWorkRenderItems(rows, { messageStreamShowReasoning: true });
  const groups = foldConsecutiveSummaryGroups(items);
  const group = groups[0];
  const visible = group?.kind === "consecutiveSummaryGroup" ? group.items : items;
  if (groups.length !== 1 || visible.length !== rows.length ||
      (rows.length > 1 && (group?.kind !== "consecutiveSummaryGroup" || group.hasActiveItem !== streaming))) {
    throw new Error("The live reasoning group lost a row or has the wrong active state.");
  }

  if (phase <= 20) {
    const state = streaming ? "running" : "completedSuccess";
    const [unit] = buildConversationTurnRenderUnits([
      { kind: "turnHeader", rowId: 1, turnId: "bench", createdAt: 1, createdAtSeq: 1, origin: "userInput",
        startedAt: 1, ...(streaming ? {} : { endedAt: 23_000 }), state },
      { kind: "userInput", rowId: 2, turnId: "bench", createdAt: 2, createdAtSeq: 2, text: "Review these changes.", origin: "realUser" },
      ...rows,
    ], { sessionPhase: state });
    if (!unit || unit.isRunning !== streaming) throw new Error("Incorrect turn state.");
    flushSync(() => root.render(
      <OrvletIntlProvider><TabStoreProvider><PlatformProvider platform={platform}>
        <TooltipProvider><ServiceProvider services={services}>
          <WorkHistoryDefaultOpenContext.Provider value={true}>
            <main className="mx-auto max-w-2xl p-4">
              <ConversationTurnGroup unit={unit} context={context} />
            </main>
          </WorkHistoryDefaultOpenContext.Provider>
        </ServiceProvider></TooltipProvider>
      </PlatformProvider></TabStoreProvider></OrvletIntlProvider>,
    ));
  }
  const triggers = container.querySelectorAll<HTMLButtonElement>('[data-testid="chat-reasoning-trigger"]');
  const button = triggers[triggers.length - 1];
  if (!button || triggers.length !== rows.length) {
    throw new Error(`Turn rendered ${triggers.length} reasoning triggers at phase ${phase}, expected ${rows.length}.`);
  }
  if (!streaming) flushSync(() => button.click());
  if (button.getAttribute("aria-expanded") !== String(open)) throw new Error("Incorrect disclosure state at phase " + phase);
  if (open && !document.getElementById(button.getAttribute("aria-controls") ?? "")?.textContent?.includes(rows.at(-1)!.text)) {
    throw new Error("The reasoning disclosure omitted its completed text.");
  }
  return streaming ? "stream" : open ? "expand" : "collapse";
}

Object.assign(globalThis, { __orvletPerfBench: { step: advance } });
