import React, { act } from "react";
import { ConversationTimeline } from "@/v4/ConversationTimeline.js";
import { OrvletIntlProvider } from "@/i18n/IntlProvider.js";
import { TooltipProvider } from "@/components/ui/tooltip.js";
import { runScenario, type Components, type Env, type ScenarioName } from "./scenarios.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const parts: Components = {
  ConversationTimeline: ConversationTimeline as unknown as Components["ConversationTimeline"],
  Providers: ({ children }) => <OrvletIntlProvider><TooltipProvider>{children}</TooltipProvider></OrvletIntlProvider>,
};
const env: Env = {
  target: "chromium",
  document,
  now: () => performance.now(),
  act: (fn) => act(async () => { await fn(); }),
  nextFrame: () => new Promise((resolve) => requestAnimationFrame((t) => resolve(t))),
  watchLongTasks() {
    let count = 0;
    let totalMs = 0;
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) { count += 1; totalMs += entry.duration; }
    });
    observer.observe({ type: "longtask", buffered: false });
    return () => { observer.takeRecords().forEach((e) => { count += 1; totalMs += e.duration; }); observer.disconnect(); return { count, totalMs }; };
  },
};
(window as unknown as { __runScenario: (n: ScenarioName) => Promise<unknown> }).__runScenario = (name) => runScenario(name, env, parts);
