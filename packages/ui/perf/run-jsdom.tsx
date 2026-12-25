// jsdom target. Needs: node --experimental-test-module-mocks --import tsx (see package.json perf:render).
import { testDom } from "../test/domGlobals.js";
import { mock } from "node:test";
import { registerHooks } from "node:module";
import React, { act } from "react";
import { STUBBED_MODULES } from "./stubs.js";
import { runScenario, type Components, type Env, type RunResult, type ScenarioName } from "./scenarios.js";

// Shiki highlights finish between commits; React warns that those updates are outside act().
const consoleError = console.error;
console.error = (...args: unknown[]) => {
  if (!String(args[0]).includes("not wrapped in act")) consoleError(...args);
};
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
registerHooks({ load(url, context, nextLoad) {
  if (/\.(png|jpe?g|gif|webp|svg|mp3|wav|css)(\?.*)?$/u.test(url)) {
    return { format: "module", shortCircuit: true, source: `export default ${JSON.stringify(url)};` };
  }
  return nextLoad(url, context);
} });
for (const [path, namedExports] of Object.entries(STUBBED_MODULES)) {
  mock.module(new URL(`../src/${path}.tsx`, import.meta.url), { namedExports });
}
// JSDOM computes no layout: give the scroll viewport a size so the virtualizer renders rows.
const proto = testDom.window.HTMLElement.prototype;
for (const name of ["clientHeight", "offsetHeight"] as const) {
  Object.defineProperty(proto, name, { configurable: true, get() { return this.dataset?.v4TimelineScroll ? 720 : 0; } });
}
Object.defineProperty(proto, "offsetWidth", { configurable: true, get() { return this.dataset?.v4TimelineScroll ? 960 : 0; } });

const { ConversationTimeline } = await import("../src/v4/ConversationTimeline.js");
const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
const { TooltipProvider } = await import("../src/components/ui/tooltip.js");

const parts: Components = {
  ConversationTimeline: ConversationTimeline as unknown as Components["ConversationTimeline"],
  Providers: ({ children }) => <OrvletIntlProvider><TooltipProvider>{children}</TooltipProvider></OrvletIntlProvider>,
};
const env: Env = {
  target: "jsdom",
  document: testDom.window.document,
  now: () => performance.now(),
  act: (fn) => act(async () => { await fn(); }),
  nextFrame: () => new Promise((resolve) => testDom.window.requestAnimationFrame((t) => resolve(t))),
  watchLongTasks: () => () => undefined,
};

export function runInJsdom(name: ScenarioName): Promise<RunResult> {
  return runScenario(name, env, parts);
}
