// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/computer-use-app-tiers-row1784.test.ts
// Row 1784 (specs/computer-use.md, "App categories and control tiers"): the Denied apps list is
// rejected without asking; an approval grants a fixed tier by app category (view only for browsers
// and trading apps, click only for terminals and code editors, full otherwise).
import assert from "node:assert/strict";
import test from "node:test";
import type { ComputerUsePort, ComputerUsePortCommand } from "@orvlet/contracts";
import {
  COMPUTER_USE_TOOL_NAMES,
  computerUseAppCategory,
  computerUseAppRefusal,
  computerUseAppTier,
  isComputerUseAppDenied,
  isComputerUseBroadReachApp,
} from "@orvlet/shared";
import { createComputerUseToolEntries } from "../src/tool/handlers/computer-use.js";
import type { ToolEntry, ToolExecutionContext } from "../src/tool/types.js";

function entry(name: string, policy = { allowedApps: [] as string[], deniedApps: ["Photos"] }): ToolEntry {
  const found = createComputerUseToolEntries(policy).find((candidate) => candidate.metadata.name === name);
  assert.ok(found, name);
  return found;
}

function context(commands: ComputerUsePortCommand[]): ToolExecutionContext {
  const computerUsePort: ComputerUsePort = {
    async execute({ command }) {
      commands.push(command);
      return { ok: true, result: { ok: true }, deniedApps: ["Photos"] };
    },
  };
  return {
    computerUsePort,
    abortSignal: new AbortController().signal,
    traceId: "trace" as never,
    sessionId: "session" as never,
    toolCallId: "call",
  } as unknown as ToolExecutionContext;
}

const refusalOf = (tool: ToolEntry, input: unknown): string | undefined => {
  const result = tool.validateInput?.(input, {} as never);
  return result && "message" in result ? result.message : undefined;
};

test("categories and fixed tiers", () => {
  for (const app of ["Safari", "Google Chrome", "com.google.Chrome", "Firefox", "Arc", "Brave Browser", "Microsoft Edge"]) {
    assert.equal(computerUseAppCategory(app), "browser", app);
    assert.equal(computerUseAppTier(app), "view", app);
  }
  for (const app of ["Robinhood", "Webull", "thinkorswim", "TradingView", "Coinbase", "Interactive Brokers TWS"]) {
    assert.equal(computerUseAppCategory(app), "trading", app);
    assert.equal(computerUseAppTier(app), "view", app);
  }
  for (const app of ["Terminal", "iTerm2", "com.mitchellh.ghostty", "Warp", "Visual Studio Code", "Cursor", "Xcode", "IntelliJ IDEA", "com.jetbrains.pycharm", "Zed"]) {
    assert.equal(computerUseAppTier(app), "click", app);
  }
  for (const app of ["TextEdit", "Notes", "Mail", "Finder", "System Settings", "Preview"]) {
    assert.equal(computerUseAppTier(app), "full", app);
  }
  assert.equal(computerUseAppCategory("Safari.app"), "browser");
  assert.equal(computerUseAppCategory("/Applications/Google Chrome.app"), "browser");
});

test("broad-reach apps carry an extra warning: Finder, terminals, System Settings", () => {
  for (const app of ["Finder", "Terminal", "iTerm2", "System Settings", "com.apple.systempreferences", "Activity Monitor"]) {
    assert.equal(isComputerUseBroadReachApp(app), true, app);
  }
  for (const app of ["TextEdit", "Notes", "Safari", "Visual Studio Code"]) assert.equal(isComputerUseBroadReachApp(app), false, app);
});

test("refusals: denied apps first, then view-only and click-only tiers; reads and clicks stay allowed", () => {
  const denied = ["Photos", "com.apple.Notes"];
  assert.equal(isComputerUseAppDenied("photos", denied), true);
  assert.equal(isComputerUseAppDenied("Photos.app", denied), true);
  assert.equal(isComputerUseAppDenied("Mail", denied), false);
  assert.equal(computerUseAppRefusal({ method: "screenshot", app: "Photos" }, denied)?.code, "app_denied");
  assert.equal(computerUseAppRefusal({ method: "click", app: "Photos" }, denied)?.code, "app_denied");
  assert.equal(computerUseAppRefusal({ method: "getAppState", app: "Safari" }, denied), null, "a browser can be looked at");
  assert.equal(computerUseAppRefusal({ method: "click", app: "Safari" }, denied)?.code, "app_view_only");
  assert.equal(computerUseAppRefusal({ method: "openApp", app: "Safari" }, denied), null);
  assert.equal(computerUseAppRefusal({ method: "click", app: "Robinhood" }, denied)?.code, "app_view_only");
  assert.equal(computerUseAppRefusal({ method: "click", app: "Terminal" }, denied), null, "a terminal can be clicked");
  assert.equal(computerUseAppRefusal({ method: "typeText", app: "Terminal" }, denied)?.code, "app_click_only");
  assert.equal(computerUseAppRefusal({ method: "pressKey", app: "Visual Studio Code" }, denied)?.code, "app_click_only");
  assert.equal(computerUseAppRefusal({ method: "setValue", app: "Xcode" }, denied)?.code, "app_click_only");
  assert.equal(computerUseAppRefusal({ method: "typeText", app: "TextEdit" }, denied), null);
  assert.equal(
    computerUseAppRefusal({ method: "batch", app: "Terminal", actions: [{ method: "click" }, { method: "typeText" }] }, denied)?.code,
    "app_click_only",
  );
  assert.equal(computerUseAppRefusal({ method: "batch", app: "Safari", actions: [{ method: "wait" }, { method: "scroll" }] }, denied)?.code, "app_view_only");
  assert.equal(computerUseAppRefusal({ method: "listApps" }, denied), null, "app-less reads are not judged");
});

test("the tools fail before anything is asked: denied apps and tier refusals reach the model, not a prompt", () => {
  const click = entry(COMPUTER_USE_TOOL_NAMES.click);
  const type = entry(COMPUTER_USE_TOOL_NAMES.typeText);
  const batch = entry(COMPUTER_USE_TOOL_NAMES.batch);
  const screenshot = entry(COMPUTER_USE_TOOL_NAMES.screenshot);
  assert.match(refusalOf(click, { app: "Photos", x: 1, y: 1 }) ?? "", /^\[app_denied\] Photos is in Settings > Computer Use > Denied apps/u);
  assert.match(refusalOf(screenshot, { app: "Photos" }) ?? "", /\[app_denied\]/u, "even a read");
  assert.match(refusalOf(click, { app: "Safari", x: 1, y: 1 }) ?? "", /^\[app_view_only\] Safari is a browser/u);
  assert.match(refusalOf(type, { app: "Terminal", text: "ls" }) ?? "", /^\[app_click_only\] Terminal is a terminal/u);
  assert.match(refusalOf(type, { app: "Cursor", text: "x" }) ?? "", /\[app_click_only\] Cursor is a code editor/u);
  assert.match(
    refusalOf(batch, { app: "Terminal", actions: [{ action: "click", x: 1, y: 1 }, { action: "type_text", text: "ls" }] }) ?? "",
    /\[app_click_only\]/u,
  );
  assert.equal(refusalOf(screenshot, { app: "Safari" }), undefined, "view-only still reads");
  assert.equal(refusalOf(click, { app: "Terminal", x: 1, y: 1 }), undefined, "click-only still clicks");
  assert.equal(refusalOf(type, { app: "TextEdit", text: "hello" }), undefined);
  assert.equal(refusalOf(click, { x: 1 }), undefined, "no app: nothing to judge");
});

test("the handler refuses a denied or over-tier call before the host is asked, and refreshes the list from the host", async () => {
  const commands: ComputerUsePortCommand[] = [];
  const policy = { allowedApps: [] as string[], deniedApps: ["Photos"] };
  const click = entry(COMPUTER_USE_TOOL_NAMES.click, policy);
  const run = async (input: unknown) => (await click.handler(input, context(commands))) as { success?: boolean; message?: string } | undefined;
  const denied = await run({ app: "Photos", x: 1, y: 1 });
  assert.match(JSON.stringify(denied), /app_denied/u);
  const viewOnly = await run({ app: "Safari", x: 1, y: 1 });
  assert.match(JSON.stringify(viewOnly), /app_view_only/u);
  assert.deepEqual(commands, [], "the host was never asked");
  // A list refreshed by the host answer applies to the next call without a restart.
  await run({ app: "TextEdit", x: 1, y: 1 });
  assert.equal(commands.length, 1);
  assert.deepEqual(policy.deniedApps, ["Photos"]);
});
