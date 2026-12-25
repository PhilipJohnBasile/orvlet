// specs/conversation-actions.md — pure logic of web results, copy, regenerate, model changes,
// hooks, send shortcut, failed attachments and sketches.
import assert from "node:assert/strict";
import test from "node:test";
import type { HookInvocationRow } from "@orvlet/shared/orvlet-protocol-v4";
import {
  collectTurnWebSources,
  extractFetchedPageTitle,
  isOpenableWebUrl,
  normalizeSourceUrl,
  parseWebFetchOutput,
  parseWebSearchOutput,
  resolveWebToolKind,
} from "../src/ToolCallBlocks/renderers/webResults.js";
import {
  formatAssistantCopyText,
  markdownToPlainText,
  markdownToQuote,
} from "../src/v4/assistantCopyFormats.js";
import { classifyCopyImageLines, layoutCopyImageLines } from "../src/v4/assistantCopyImage.js";
import {
  dispatchRetryTurnWithRebase,
  isDifferentRegenerateModel,
  resolveRegenerateFilePrompt,
} from "../src/v4/regenerateTurn.js";
import {
  filterAvailableRecentConfigurations,
  isModelSwitchWarningDismissed,
  dismissModelSwitchWarning,
  parseRecentModelConfigurations,
  pushRecentModelConfiguration,
  readRecentModelConfigurations,
  recordRecentModelConfiguration,
  shouldWarnBeforeModelSwitch,
} from "../src/v4/composer/recentModelConfigurations.js";
import {
  formatReasoningLevelLabel,
  resolveConfigChangeNoticeParts,
  resolveModeMessageId,
} from "../src/v4/configChangeNotice.js";
import { summarizeHookActivity } from "../src/v4/hookActivitySummary.js";
import {
  buildComposerSendModeOverrides,
  resolveComposerSendMode,
} from "../src/v4/composer/composerSendMode.js";
import { resolveFailedAttachmentActions } from "../src/v4/composer/failedAttachments.js";
import {
  addSketchShape,
  arrowHeadPoints,
  clearSketch,
  drawSketchShape,
  fitSketchSize,
  sketchFileName,
  undoSketchShape,
  type SketchDrawTarget,
} from "../src/v4/composer/sketchModel.js";
import { resolveComposerKeyAction, shouldBareEnterFallThroughToNewline, shouldBareEnterInsertNewlineInMultilineDraft } from "../src/shortcuts/composerShortcuts.js";
import { resolveEffectiveShortcutBindings } from "../src/shortcuts/bindings.js";
import enUS from "../src/i18n/locales/en-US.js";

const messages = enUS as Record<string, string>;

// ── Web search / fetch ──

const FORMATTED_SEARCH = [
  'Web search results for query: "orvlet example"',
  "",
  "Summary:",
  "Example Domain is reserved for documentation.",
  "",
  "Links:",
  "- [Example Domain](https://example.com/)",
  "- [IANA](https://www.iana.org/help/example-domains)",
  "- [Example Domain](https://EXAMPLE.com#top)",
  "",
  "Cite the links listed above as Markdown hyperlinks in your reply to the user.",
].join("\n");

test("web tool kinds are recognized by name only", () => {
  assert.equal(resolveWebToolKind("WebSearch"), "search");
  assert.equal(resolveWebToolKind("web_search"), "search");
  assert.equal(resolveWebToolKind("WebFetch"), "fetch");
  assert.equal(resolveWebToolKind("web_fetch"), "fetch");
  assert.equal(resolveWebToolKind("mcp__search__web_search"), null);
  assert.equal(resolveWebToolKind("Grep"), null);
});

test("formatted search text yields query, summary and deduplicated results", () => {
  const view = parseWebSearchOutput({ query: "ignored" }, FORMATTED_SEARCH);
  assert.ok(view);
  assert.equal(view.query, "orvlet example");
  assert.equal(view.summary, "Example Domain is reserved for documentation.");
  assert.deepEqual(
    view.results.map((result) => [result.title, result.host]),
    [
      ["Example Domain", "example.com"],
      ["IANA", "iana.org"],
    ],
  );
});

test("structured search JSON is read, merging results and sources", () => {
  const view = parseWebSearchOutput(
    { query: "q" },
    JSON.stringify({
      query: "structured",
      results: [{ url: "https://a.test/x", title: "A", pageAge: "2 days" }],
      sources: [{ url: "https://a.test/x/" }, { url: "https://b.test", title: "B" }],
      durationMs: 5,
    }),
  );
  assert.ok(view);
  assert.equal(view.query, "structured");
  assert.deepEqual(
    view.results.map((result) => result.url),
    ["https://a.test/x", "https://b.test"],
  );
  assert.equal(view.results[0]?.pageAge, "2 days");
});

test("search without parseable output keeps the input query", () => {
  assert.deepEqual(parseWebSearchOutput({ query: "only input" }, undefined), {
    query: "only input",
    results: [],
  });
  assert.equal(parseWebSearchOutput({}, "no links here"), null);
});

test("fetched page titles come from <title> or a leading heading", () => {
  assert.equal(
    extractFetchedPageTitle("<html><head><title> Example &amp; Co </title></head></html>"),
    "Example & Co",
  );
  assert.equal(extractFetchedPageTitle("# Example Domain\n\nThis domain is for use"), "Example Domain");
  assert.equal(extractFetchedPageTitle("Plain text first\n# Late heading"), undefined);
});

test("fetch output reads JSON facts or falls back to the input URL", () => {
  const structured = parseWebFetchOutput(
    { url: "https://example.com", prompt: "p" },
    {
      url: "https://example.com",
      finalUrl: "https://www.example.com/",
      status: 200,
      contentType: "text/html",
      bytes: 1256,
      result: "# Example Domain\nBody",
    },
  );
  assert.equal(structured.title, "Example Domain");
  assert.equal(structured.host, "example.com");
  assert.equal(structured.status, 200);
  const text = parseWebFetchOutput({ url: "https://example.org/a" }, "Some page text");
  assert.equal(text.finalUrl, "https://example.org/a");
  assert.equal(text.excerpt, "Some page text");
  assert.equal(text.title, undefined);
});

test("turn sources dedupe across tools, skip failed fetches and non-web URLs", () => {
  const sources = collectTurnWebSources([
    { toolName: "WebSearch", input: { query: "x" }, output: FORMATTED_SEARCH, status: "success" },
    {
      toolName: "WebFetch",
      input: { url: "https://example.com" },
      output: "# Example Domain",
      status: "success",
    },
    { toolName: "WebFetch", input: { url: "https://failed.test" }, output: "boom", status: "error" },
    { toolName: "WebFetch", input: { url: "file:///etc/passwd" }, output: "x", status: "success" },
    { toolName: "Read", input: { file_path: "/tmp/a" }, output: "https://nope.test" },
  ]);
  assert.deepEqual(
    sources.map((source) => source.url),
    ["https://example.com/", "https://www.iana.org/help/example-domains"],
  );
  assert.equal(normalizeSourceUrl("HTTPS://Example.com/path/#frag"), "https://example.com/path");
  assert.equal(isOpenableWebUrl("javascript:alert(1)"), false);
  assert.equal(isOpenableWebUrl("https://example.com"), true);
});

// ── Copy ──

test("plain-text copy removes markdown syntax but keeps code and list markers", () => {
  const markdown = [
    "## Result",
    "",
    "Use **bold** and *italic* with `code` and [a link](https://x.test).",
    "- [x] done item",
    "> quoted",
    "```ts",
    "const a = **1**;",
    "```",
    "| a | b |",
    "| --- | --- |",
    "| 1 | 2 |",
  ].join("\n");
  assert.equal(
    markdownToPlainText(markdown),
    [
      "Result",
      "",
      "Use bold and italic with code and a link.",
      "- done item",
      "quoted",
      "const a = **1**;",
      "a\tb",
      "1\t2",
    ].join("\n"),
  );
});

test("quote copy prefixes every line and markdown copy is unchanged", () => {
  assert.equal(markdownToQuote("one\n\ntwo\n"), "> one\n>\n> two");
  assert.equal(formatAssistantCopyText("**x**", "markdown"), "**x**");
  assert.equal(formatAssistantCopyText("**x**", "plain"), "x");
});

test("image copy wraps lines, keeps code verbatim and truncates at the height cap", () => {
  const lines = classifyCopyImageLines("# Title\nword *word* word\n```\n\tcode\n```");
  assert.deepEqual(
    lines.map((line) => line.style),
    ["heading", "body", "code"],
  );
  assert.equal(lines[2]?.text, "  code");
  const measure = (text: string) => text.length * 10;
  const layout = layoutCopyImageLines(lines, measure, 100, 10_000);
  assert.deepEqual(
    layout.lines.map((line) => line.text),
    ["Title", "word word", "word", "  code"],
  );
  assert.equal(layout.truncated, false);
  const tight = layoutCopyImageLines(
    classifyCopyImageLines("a\nb\nc\nd"),
    measure,
    100,
    50,
  );
  assert.equal(tight.truncated, true);
  assert.ok(tight.lines.at(-1)?.text.endsWith("…"));
  const long = layoutCopyImageLines(
    [{ text: "x".repeat(25), style: "body" }],
    measure,
    100,
    10_000,
  );
  assert.deepEqual(
    long.lines.map((line) => line.text.length),
    [10, 10, 5],
  );
});

// ── Regenerate ──

test("regenerate after the user's own file undo rebases a stale retry once", async () => {
  const ack = (status: "accepted" | "stale", revisionAtDecision: number) => ({
    commandId: "c",
    status,
    revisionAtDecision,
    ...(status === "stale" ? { reasonCode: "proto.staleRevision" } : {}),
  });
  // The undo moved the runtime to revision 19 while the projection still shows 18.
  const seen: number[] = [];
  const runtime = async (base: number) => {
    seen.push(base);
    return base === 19 ? ack("accepted", 19) : ack("stale", 19);
  };
  assert.equal((await dispatchRetryTurnWithRebase(runtime, 18, true)).status, "accepted");
  assert.deepEqual(seen, [18, 19]);
  // Without a preceding undo a stale answer is final.
  seen.length = 0;
  assert.equal((await dispatchRetryTurnWithRebase(runtime, 18, false)).status, "stale");
  assert.deepEqual(seen, [18]);
  // Only one rebase: a runtime that keeps moving is not chased.
  seen.length = 0;
  const moving = async (base: number) => {
    seen.push(base);
    return ack("stale", base + 1);
  };
  assert.equal((await dispatchRetryTurnWithRebase(moving, 18, true)).status, "stale");
  assert.deepEqual(seen, [18, 19]);
});

test("regenerate asks about active file changes and offers undo only when possible", () => {
  assert.deepEqual(resolveRegenerateFilePrompt(undefined, true), { kind: "none" });
  assert.deepEqual(
    resolveRegenerateFilePrompt({ fileChanges: { additions: 1, deletions: 0, files: 0 } }, true),
    { kind: "none" },
  );
  assert.deepEqual(
    resolveRegenerateFilePrompt(
      { fileChanges: { additions: 1, deletions: 0, files: 2, state: "reverted" } },
      true,
    ),
    { kind: "none" },
  );
  assert.deepEqual(
    resolveRegenerateFilePrompt(
      { fileChanges: { additions: 1, deletions: 0, files: 2 }, actions: { canRewindFiles: true } },
      true,
    ),
    { kind: "ask", files: 2, canUndo: true },
  );
  assert.deepEqual(
    resolveRegenerateFilePrompt(
      { fileChanges: { additions: 1, deletions: 0, files: 1 }, actions: { canRewindFiles: true } },
      false,
    ),
    { kind: "ask", files: 1, canUndo: false },
  );
  assert.equal(isDifferentRegenerateModel({ provider: "p", model: "m" }, undefined), false);
  assert.equal(
    isDifferentRegenerateModel({ provider: "p", model: "m" }, { provider: "p", model: "m" }),
    false,
  );
  assert.equal(
    isDifferentRegenerateModel({ provider: "p", model: "m" }, { provider: "p", model: "n" }),
    true,
  );
});

// ── Model picker ──

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    data,
  };
}

test("recent configurations dedupe, move to front and cap at five", () => {
  let list = pushRecentModelConfiguration([], { providerId: "a", modelId: "1", reasoningLevel: "high" });
  list = pushRecentModelConfiguration(list, { providerId: "a", modelId: "1", reasoningLevel: "low" });
  list = pushRecentModelConfiguration(list, { providerId: "a", modelId: "1", reasoningLevel: "high" });
  assert.deepEqual(
    list.map((entry) => entry.reasoningLevel),
    ["high", "low"],
  );
  for (let index = 2; index < 9; index += 1) {
    list = pushRecentModelConfiguration(list, { providerId: "a", modelId: String(index) });
  }
  assert.equal(list.length, 5);
  assert.equal(list[0]?.modelId, "8");
});

test("recent configurations survive unreadable storage and filter missing models", () => {
  assert.deepEqual(parseRecentModelConfigurations("{not json"), []);
  assert.deepEqual(parseRecentModelConfigurations('[{"providerId":1}]'), []);
  const throwing = {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("blocked");
    },
  };
  assert.deepEqual(readRecentModelConfigurations(throwing), []);
  assert.doesNotThrow(() => recordRecentModelConfiguration({ providerId: "a", modelId: "b" }, throwing));
  const storage = memoryStorage();
  recordRecentModelConfiguration({ providerId: "ollama", modelId: "qwen", reasoningLevel: "default" }, storage);
  recordRecentModelConfiguration({ providerId: "gone", modelId: "old" }, storage);
  const available = filterAvailableRecentConfigurations(
    readRecentModelConfigurations(storage),
    (provider) => provider === "ollama",
  );
  assert.deepEqual(available, [{ providerId: "ollama", modelId: "qwen", reasoningLevel: "default" }]);
});

test("the mid-task switch warning shows only for a different model in an existing task", () => {
  const current = { provider: "ollama", model: "a" };
  const base = { hasTaskHistory: true, current, dismissed: false };
  assert.equal(shouldWarnBeforeModelSwitch({ ...base, next: { provider: "ollama", model: "b" } }), true);
  assert.equal(shouldWarnBeforeModelSwitch({ ...base, next: current }), false);
  assert.equal(
    shouldWarnBeforeModelSwitch({ ...base, hasTaskHistory: false, next: { provider: "x", model: "y" } }),
    false,
  );
  assert.equal(
    shouldWarnBeforeModelSwitch({ ...base, dismissed: true, next: { provider: "x", model: "y" } }),
    false,
  );
  assert.equal(
    shouldWarnBeforeModelSwitch({ ...base, current: null, next: { provider: "x", model: "y" } }),
    false,
  );
  const storage = memoryStorage();
  assert.equal(isModelSwitchWarningDismissed(storage), false);
  dismissModelSwitchWarning(storage);
  assert.equal(isModelSwitchWarningDismissed(storage), true);
});

test("config change markers produce model, reasoning and mode notices", () => {
  const format = (provider: string, model: string) => `${provider}/${model}`;
  assert.deepEqual(
    resolveConfigChangeNoticeParts({ toProvider: "p", toModel: "m", toThought: "" }, format),
    [{ kind: "using", model: "p/m" }],
  );
  assert.deepEqual(
    resolveConfigChangeNoticeParts(
      { fromProvider: "p", fromModel: "a", toProvider: "p", toModel: "b", toThought: "" },
      format,
    ),
    [{ kind: "model", from: "p/a", to: "p/b" }],
  );
  assert.deepEqual(
    resolveConfigChangeNoticeParts(
      {
        fromProvider: "p",
        fromModel: "a",
        toProvider: "p",
        toModel: "a",
        toThought: "low",
        fromThought: "high",
        fromMode: "build",
        toMode: "plan",
      },
      format,
    ),
    [
      { kind: "thought", from: "high", to: "low" },
      { kind: "mode", from: "build", to: "plan" },
    ],
  );
  // A legacy marker without the optional fields is a model switch.
  assert.deepEqual(
    resolveConfigChangeNoticeParts(
      { fromProvider: "p", fromModel: "a", toProvider: "p", toModel: "a", toThought: "" },
      format,
    ),
    [{ kind: "model", from: "p/a", to: "p/a" }],
  );
  assert.equal(formatReasoningLevelLabel("high"), "High");
  assert.equal(formatReasoningLevelLabel(""), "Default");
  assert.equal(messages[resolveModeMessageId("build")!], "Ask before changes");
  assert.equal(resolveModeMessageId("unknown"), null);
});

// ── Hooks ──

function hookRow(executions: HookInvocationRow["executions"]): HookInvocationRow {
  return {
    rowId: 1,
    kind: "hookInvocation",
    hookInvocationId: "h",
    hookEventName: "PreToolUse",
    hookCount: executions.length,
    state: "completed",
    startedAt: 0,
    lane: "toolBefore",
    executions,
  } as unknown as HookInvocationRow;
}

function execution(
  overrides: Partial<HookInvocationRow["executions"][number]>,
): HookInvocationRow["executions"][number] {
  return {
    hookRunId: `run-${Math.random()}`,
    hookIndex: 0,
    didExecute: true,
    state: "completed",
    outcome: "success",
    startedAt: 0,
    displayName: "lint",
    sourceKind: "project",
    ...overrides,
  };
}

test("hook summary counts ran, blocked and failed hooks", () => {
  const summary = summarizeHookActivity([
    hookRow([
      execution({}),
      execution({ outcome: "blocked", blockReason: "no" }),
      execution({ outcome: "timed_out" }),
      execution({ state: "failed", outcome: "cancelled" }),
      execution({ didExecute: false, outcome: "blocked" }),
    ]),
  ]);
  assert.deepEqual(summary, { ran: 4, blocked: 1, failed: 1 });
});

// ── Send shortcut ──

test("send shortcut modes map onto the shortcut registry bindings", () => {
  const defaults = resolveEffectiveShortcutBindings(undefined);
  assert.equal(resolveComposerSendMode(defaults), "enter");
  const modOverrides = buildComposerSendModeOverrides({ newTask: ["CmdOrCtrl+n"] }, "modEnter");
  assert.deepEqual(modOverrides, {
    newTask: ["CmdOrCtrl+n"],
    composerSend: ["CmdOrCtrl+Enter"],
    composerInsertNewline: ["Shift+Enter"],
    // specs/task-quick-actions.md §9: send in background moves off the send key.
    composerSendInBackground: ["CmdOrCtrl+Shift+Enter"],
  });
  const modEffective = resolveEffectiveShortcutBindings(modOverrides);
  assert.equal(resolveComposerSendMode(modEffective), "modEnter");
  assert.equal(shouldBareEnterFallThroughToNewline(modEffective), true);
  const mac = { platform: "MacIntel", userAgent: "Macintosh" };
  const enter = { key: "Enter", code: "Enter", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };
  assert.equal(resolveComposerKeyAction(enter, modEffective, mac), null);
  assert.equal(resolveComposerKeyAction({ ...enter, metaKey: true }, modEffective, mac), "send");
  assert.deepEqual(buildComposerSendModeOverrides(modOverrides, "enter"), { newTask: ["CmdOrCtrl+n"] });
  assert.equal(
    resolveComposerSendMode(resolveEffectiveShortcutBindings({ composerSend: ["F9"] })),
    "custom",
  );
});

// ── Failed attachments ──

test("send without files is offered once the other attachments are ready", () => {
  const items = [
    { id: "1", filename: "a.png", uploadStatus: "failed" },
    { id: "2", filename: "b.pdf", uploadStatus: "ready" },
  ];
  assert.deepEqual(resolveFailedAttachmentActions(items), {
    failedIds: ["1"],
    failedNames: ["a.png"],
    canSendWithoutFailed: true,
  });
  assert.equal(
    resolveFailedAttachmentActions([...items, { id: "3", filename: "c", uploadStatus: "uploading" }])
      .canSendWithoutFailed,
    false,
  );
  assert.equal(resolveFailedAttachmentActions(items.slice(1)).canSendWithoutFailed, false);
});

// ── Sketch ──

test("sketch history adds, undoes and ignores empty shapes", () => {
  let history = clearSketch();
  history = addSketchShape(history, { kind: "pen", color: "#000", width: 2, points: [] });
  history = addSketchShape(history, { kind: "text", color: "#000", size: 12, at: { x: 0, y: 0 }, text: " " });
  assert.equal(history.shapes.length, 0);
  history = addSketchShape(history, {
    kind: "rect",
    color: "#000",
    width: 2,
    from: { x: 10, y: 10 },
    to: { x: 0, y: 0 },
  });
  history = addSketchShape(history, {
    kind: "arrow",
    color: "#000",
    width: 2,
    from: { x: 0, y: 0 },
    to: { x: 10, y: 0 },
  });
  assert.equal(history.shapes.length, 2);
  history = undoSketchShape(history);
  assert.equal(history.shapes.length, 1);
  assert.deepEqual(undoSketchShape(clearSketch()), clearSketch());
  const calls: string[] = [];
  const target = new Proxy({} as SketchDrawTarget, {
    get: (_target, key) => (...args: unknown[]) => calls.push(`${String(key)}(${args.join(",")})`),
    set: () => true,
  });
  drawSketchShape(target, history.shapes[0]!);
  assert.deepEqual(calls, ["strokeRect(0,0,10,10)"]);
  const [left, right] = arrowHeadPoints({ x: 0, y: 0 }, { x: 10, y: 0 }, 5);
  assert.ok(left.x < 10 && right.x < 10 && Math.abs(left.y + right.y) < 1e-9 && left.y !== 0);
  assert.deepEqual(fitSketchSize(4800, 1200), { width: 2400, height: 600 });
  assert.deepEqual(fitSketchSize(0, 0), { width: 1200, height: 800 });
  assert.equal(sketchFileName(new Date(2026, 8, 5, 7, 3, 9)), "sketch-20260905-070309.png");
  assert.equal(sketchFileName(new Date(), "shot.jpeg"), "shot-annotated.png");
});

test("every conversation action message exists in the English catalog", () => {
  for (const id of [
    "chat.message.copyAs.plain",
    "chat.message.copyAs.markdown",
    "chat.message.copyAs.quote",
    "chat.message.copyAs.image",
    "chat.message.regenerate",
    "chat.message.regenerateWith",
    "chat.sources.title",
    "chat.toolCall.web.searched",
    "chat.toolCall.web.fetched",
    "chat.configChange.reasoning",
    "chat.configChange.mode",
    "chat.modelSwitchWarning.description",
    "chat.hooks.summary.ran.other",
    "chat.sendShortcut.label",
    "chat.attachments.upload.retryNamed",
    "chat.attachments.failedBanner.sendWithout",
    "chat.sketch.drawSketch",
  ]) {
    assert.ok(messages[id], `missing ${id}`);
  }
  assert.equal(
    messages["chat.modelSwitchWarning.description"],
    "Switching models mid-task can lose cached context and change behavior.",
  );
});

test("row 3135: multiline-needs-modifier send mode", () => {
  const bare = { metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };
  assert.equal(shouldBareEnterInsertNewlineInMultilineDraft(bare, true, "one line"), false);
  assert.equal(shouldBareEnterInsertNewlineInMultilineDraft(bare, true, "a\nb"), true);
  assert.equal(shouldBareEnterInsertNewlineInMultilineDraft(bare, false, "a\nb"), false);
  assert.equal(shouldBareEnterInsertNewlineInMultilineDraft({ ...bare, metaKey: true }, true, "a\nb"), false);
  const o = buildComposerSendModeOverrides({}, "enterMultilineMod");
  assert.deepEqual(o.composerSend, ["Enter", "CmdOrCtrl+Enter"]);
  assert.equal(
    resolveComposerSendMode({ composerSend: o.composerSend!, composerInsertNewline: o.composerInsertNewline! }),
    "enterMultilineMod",
  );
});
