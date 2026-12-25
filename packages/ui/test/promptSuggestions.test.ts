// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/promptSuggestions.test.ts
// Prompt suggestions (specs/prompt-suggestions.md): project chips from file facts, the next-prompt
// request and answer parsing, and the settings defaults.
import assert from "node:assert/strict";
import test from "node:test";
import { EditorState } from "@codemirror/state";
import { appSettingsSchema } from "@orvlet/shared";
import {
  MAX_PROJECT_SUGGESTIONS,
  buildNextPromptMessages,
  classifyVisibleEditorPrompt,
  nextPromptConversation,
  nextPromptSelection,
  parseNextPromptSuggestion,
  parsePackageJson,
  projectPromptSuggestions,
  resolvePromptSuggestionSettings,
  routeVisibleEditorPrompt,
  visibleEditorPromptSuggestion,
  visibleEditorText,
  VISIBLE_EDITOR_PROMPT_MAX_CHARS,
  VISIBLE_EDITOR_PROMPT_MAX_LINES,
  type ProjectFileFacts,
} from "../src/v4/composer/promptSuggestions.js";
import { finishedTurnKey } from "../src/v4/composer/NextPromptSuggestion.js";

const none: ProjectFileFacts = { packageJson: null, lockFiles: [], hasReadme: false, hasPyproject: false, hasCargo: false, hasGoMod: false, uncommittedChanges: 0 };

test("project suggestions follow the files: package manager, scripts, other ecosystems, README", () => {
  assert.deepEqual(
    projectPromptSuggestions({ ...none, packageJson: { scripts: { test: "vitest", lint: "eslint ." } }, lockFiles: ["pnpm-lock.yaml"], hasReadme: true, uncommittedChanges: 3 }),
    [
      "Review my 3 uncommitted changes and point out problems",
      "Run `pnpm test` and fix any failing tests",
      "Run `pnpm run lint` and fix the problems it reports",
      "Explain how this project is organized, starting from README.md",
    ],
  );
  assert.deepEqual(projectPromptSuggestions({ ...none, packageJson: { scripts: { test: "jest", typecheck: "tsc" } } }), [
    "Run `npm test` and fix any failing tests",
    "Run `npm run typecheck` and fix the type errors",
    "Write a README.md that explains what this project does and how to run it",
  ]);
  assert.equal(projectPromptSuggestions({ ...none, hasPyproject: true, hasReadme: true })[0], "Run the Python tests with pytest and fix any failures");
  assert.equal(projectPromptSuggestions({ ...none, hasCargo: true })[0], "Run `cargo test` and fix any failures");
  assert.equal(projectPromptSuggestions({ ...none, hasGoMod: true })[0], "Run `go test ./...` and fix any failures");
  assert.equal(projectPromptSuggestions({ ...none, uncommittedChanges: 1 })[0], "Review my 1 uncommitted change and point out problems");
  assert.equal(projectPromptSuggestions({ ...none, packageJson: { scripts: { test: "x" } }, lockFiles: ["yarn.lock"] })[0], "Run `yarn test` and fix any failing tests");
  assert.ok(projectPromptSuggestions({ ...none, packageJson: { scripts: { test: "x", lint: "y" } }, uncommittedChanges: 9, hasReadme: true }).length <= MAX_PROJECT_SUGGESTIONS);
  assert.equal(parsePackageJson("{not json"), null);
  assert.equal(parsePackageJson("[1]"), null);
  assert.deepEqual(parsePackageJson('{"scripts":{"test":"x"}}'), { scripts: { test: "x" } });
});

test("the next-prompt request carries recent visible text within limits", () => {
  const rows = [
    { kind: "turnHeader" },
    { kind: "userInput", text: "old question" },
    { kind: "toolCall", text: "secret tool output" },
    ...Array.from({ length: 10 }, (_, index) => ({ kind: index % 2 === 0 ? "userInput" : "assistantText", text: `line ${index}` })),
  ];
  const conversation = nextPromptConversation(rows);
  assert.equal(conversation.length, 8);
  assert.equal(conversation[0]!.text, "line 2");
  assert.equal(conversation.at(-1)!.role, "assistant");
  const messages = buildNextPromptMessages(rows)!;
  assert.equal(messages[0]!.role, "system");
  assert.doesNotMatch(messages[1]!.content, /secret tool output/);
  assert.match(messages[1]!.content, /User: line 8\n\nAssistant: line 9\n\nThe user's next prompt:$/);
  assert.equal(buildNextPromptMessages([{ kind: "userInput", text: "only a question" }]), null, "nothing before an answer");
  const long = nextPromptConversation([{ kind: "userInput", text: "q" }, { kind: "assistantText", text: "x".repeat(9000) }]);
  assert.equal(long.length, 1, "the budget stops at 6,000 characters");
  assert.equal(long[0]!.text.length, 6000);
  assert.deepEqual(nextPromptSelection({ providerId: "p", modelId: "m", options: { reasoningLevel: "high" } }, ["low", "high"]), {
    providerId: "p",
    modelId: "m",
    options: { reasoningLevel: "low" },
  });
  assert.equal(nextPromptSelection(undefined, []), null);
});

test("answers are cleaned; answer-like lines and empty answers show nothing", () => {
  assert.equal(parseNextPromptSuggestion('\n"Add tests for the parser"\nextra'), "Add tests for the parser");
  assert.equal(parseNextPromptSuggestion("Next prompt: run the linter"), "run the linter");
  assert.equal(parseNextPromptSuggestion("Sure, here is what I would ask"), null);
  assert.equal(parseNextPromptSuggestion("I think the user wants tests"), null);
  assert.equal(parseNextPromptSuggestion("   "), null);
  assert.equal(parseNextPromptSuggestion("y".repeat(300))!.length, 200);
});

test("visible editor prompts use only bounded visible ranges and classify locally", () => {
  const source = "hidden TODO\nconst ready = true;\n// FIXME this\nexpect(ready).toBe(true);\ncatch (error) {}";
  const doc = EditorState.create({ doc: source }).doc;
  const implementationStart = source.indexOf("const ready");
  const assertionStart = source.indexOf("expect");
  const assertionEnd = source.indexOf("\n", assertionStart);
  assert.equal(
    visibleEditorPromptSuggestion(doc, [
      { from: implementationStart, to: source.indexOf("\n", implementationStart) },
      { from: assertionStart, to: assertionEnd },
    ]),
    "Check the tests shown in the visible code for an important missing case.",
    "disjoint CodeMirror visible ranges are classified; TODO, FIXME and catch outside them are ignored",
  );
  assert.equal(
    visibleEditorPromptSuggestion(doc, [{ from: source.indexOf("FIXME"), to: source.indexOf("FIXME") + 10 }]),
    "Resolve the TODO, FIXME, or XXX marker shown in the visible code and add a focused test.",
    "the TODO/FIXME rule has priority over later categories",
  );
  assert.equal(
    classifyVisibleEditorPrompt("try { save() } catch (error) { throw error }")?.startsWith("Review the failure path"),
    true,
  );
  assert.equal(classifyVisibleEditorPrompt("const answer = 42"), null);
  assert.equal(visibleEditorPromptSuggestion(doc, []), null);

  const routed: Array<{ kind: string; text: string; workspace?: string; path?: string; identity?: string }> = [];
  assert.equal(
    routeVisibleEditorPrompt(
      { text: "Review the visible failure path", workspacePath: "/same/path", workspaceIdentity: " remote://one " },
      {
        addToChat: (request) => { routed.push({ kind: "composer", text: request.text, workspace: request.workspaceKey }); return true; },
        addToDraft: () => assert.fail("a matching composer accepted the prompt"),
      },
    ),
    "composer",
  );
  assert.deepEqual(routed, [{ kind: "composer", text: "Review the visible failure path", workspace: "remote://one" }]);
  assert.equal(
    routeVisibleEditorPrompt(
      { text: "Review the visible failure path", workspacePath: "/same/path", workspaceIdentity: "remote://two" },
      {
        addToChat: (request) => { routed.push({ kind: "miss", text: request.text, workspace: request.workspaceKey }); return false; },
        addToDraft: (path, text, identity) => routed.push({ kind: "draft", text, path, identity }),
      },
    ),
    "draft",
  );
  assert.deepEqual(routed.slice(1), [
    { kind: "miss", text: "Review the visible failure path", workspace: "remote://two" },
    { kind: "draft", text: "Review the visible failure path", path: "/same/path", identity: "remote://two" },
  ]);

  const eightyLines = Array.from({ length: VISIBLE_EDITOR_PROMPT_MAX_LINES }, (_, index) => (index === 79 ? "TODO" : "plain line")).join("\n");
  const eightyOneLines = `${Array.from({ length: VISIBLE_EDITOR_PROMPT_MAX_LINES }, () => "plain line").join("\n")}\nTODO outside the inspected line bound`;
  const all = (text: string) => ({ sliceString: (from: number, to: number) => text.slice(from, to) });
  assert.equal(visibleEditorPromptSuggestion(all(eightyLines), [{ from: 0, to: eightyLines.length }])?.startsWith("Resolve the TODO"), true);
  assert.equal(visibleEditorPromptSuggestion(all(eightyOneLines), [{ from: 0, to: eightyOneLines.length }]), null, "text after the line bound is ignored");
  const overCharBound = `${"x".repeat(VISIBLE_EDITOR_PROMPT_MAX_CHARS)} TODO`;
  assert.equal(visibleEditorPromptSuggestion(all(overCharBound), [{ from: 0, to: overCharBound.length }]), null);
  assert.equal(visibleEditorText(all("first hidden second"), [{ from: 6, to: 12 }]), "hidden");
  let extractedCharacters = 0;
  const largeSingleLine = {
    sliceString: (from: number, to: number) => {
      extractedCharacters += to - from;
      return "x".repeat(to - from);
    },
  };
  visibleEditorText(largeSingleLine, [{ from: 0, to: 1_000_000 }]);
  assert.ok(extractedCharacters <= VISIBLE_EDITOR_PROMPT_MAX_CHARS, "even a very long visible line is sliced within the character bound");
});

test("a suggestion needs an idle task whose latest turn finished successfully", () => {
  const snapshot = (state: string, canStop = false) => ({
    control: { canStop } as never,
    rows: { window: [{ kind: "turnHeader", rowId: 1, state: "completedSuccess" }, { kind: "turnHeader", rowId: 7, state }] as never, totalCount: 2, firstRowId: 1 },
  });
  assert.equal(finishedTurnKey(snapshot("completedSuccess"), "s"), "s:7");
  assert.equal(finishedTurnKey(snapshot("failed"), "s"), null);
  assert.equal(finishedTurnKey(snapshot("completedSuccess", true), "s"), null);
  assert.equal(finishedTurnKey(snapshot("completedSuccess"), null), null);
});

test("settings default to project suggestions on and the next prompt off; bad values read as absent", () => {
  assert.deepEqual(resolvePromptSuggestionSettings(undefined), { projectFiles: true, connectedApps: true, nextPrompt: false, nextPromptCloud: false, webPages: true });
  assert.deepEqual(resolvePromptSuggestionSettings({ nextPrompt: true }), { projectFiles: true, connectedApps: true, nextPrompt: true, nextPromptCloud: false, webPages: true });
  assert.deepEqual(resolvePromptSuggestionSettings({ connectedApps: false }), { projectFiles: true, connectedApps: false, nextPrompt: false, nextPromptCloud: false, webPages: true });
  const parsed = appSettingsSchema.parse({ promptSuggestions: { projectFiles: "yes", nextPrompt: true } }) as { promptSuggestions?: { projectFiles?: boolean; nextPrompt?: boolean } };
  assert.deepEqual(resolvePromptSuggestionSettings(parsed.promptSuggestions), { projectFiles: true, connectedApps: true, nextPrompt: true, nextPromptCloud: false, webPages: true });
});
