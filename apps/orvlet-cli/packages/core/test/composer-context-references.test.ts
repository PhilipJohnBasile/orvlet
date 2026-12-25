// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/composer-context-references.test.ts
// Composer context references (specs/composer-context-references.md): parsing, the tool call each
// reference runs through the executor, denial notes, caps, and no expansion for subagents.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  COMPOSER_CONTEXT_ITEM_MAX_CHARS,
  buildComposerContextBody,
  composerReferenceToolCall,
  injectComposerContextFromTurn,
  isPrivateShellComposerMessage,
  isShellOnlyComposerMessage,
  parseComposerContextReferences,
} from "../src/runtime/methods/composer-context.ts";

test("parsing: first-line !, URLs, @diff, git refs, resources, masking and caps", () => {
  const refs = parseComposerContextReferences(
    [
      "!ls -la src",
      "Compare @diff with @git:HEAD~1 and read @https://example.com/docs, please.",
      "Also [@notes:Today](mcp-resource://notes/notes%3A%2F%2Ftoday) and @notes:notes://pixel",
      "Ignore @git:--output=/tmp/x, @unknown:thing, mail@example.com and @git:~evil.",
    ].join("\n"),
    new Set(["notes"]),
  );
  assert.deepEqual(
    refs.map((ref) => ({ ...ref, index: undefined })),
    [
      { kind: "shell", command: "ls -la src", index: undefined },
      { kind: "diff", index: undefined },
      { kind: "git", ref: "HEAD~1", index: undefined },
      { kind: "url", url: "https://example.com/docs", index: undefined },
      { kind: "resource", server: "notes", uri: "notes://today", index: undefined },
      { kind: "resource", server: "notes", uri: "notes://pixel", index: undefined },
    ],
  );
  // `!` only counts at the start of the message.
  assert.deepEqual(parseComposerContextReferences("run !ls please"), []);
  assert.deepEqual(parseComposerContextReferences("! ls"), []);
  // A server that is not connected is plain text; reserved names never are resources.
  assert.deepEqual(parseComposerContextReferences("@notes:x", new Set()), []);
  assert.deepEqual(parseComposerContextReferences("@git:main", new Set(["git"])).map((ref) => ref.kind), ["git"]);
  // Per-kind caps and duplicates.
  const many = parseComposerContextReferences(
    "@https://a.test @https://b.test @https://c.test @https://d.test @diff @diff @https://a.test",
  );
  assert.equal(many.filter((ref) => ref.kind === "url").length, 3);
  assert.equal(many.filter((ref) => ref.kind === "diff").length, 1);
});

test("each reference maps to an ordinary tool call", () => {
  assert.deepEqual(composerReferenceToolCall({ kind: "shell", index: 0, command: "ls" }).input, {
    command: "ls",
    description: "Run the command from the user's message",
  });
  assert.equal(
    composerReferenceToolCall({ kind: "git", index: 0, ref: "HEAD@{1}" }).input.command,
    "git --no-pager show --no-ext-diff --no-textconv --stat --format=fuller 'HEAD@{1}'",
  );
  assert.equal(composerReferenceToolCall({ kind: "diff", index: 0 }).input.command, "git --no-pager diff --no-ext-diff --no-textconv HEAD");
  const fetch = composerReferenceToolCall({ kind: "url", index: 0, url: "https://example.com/" });
  assert.equal(fetch.name, "WebFetch");
  assert.equal(fetch.input.url, "https://example.com/");
  assert.equal(composerReferenceToolCall({ kind: "resource", index: 0, server: "s", uri: "u" }).name, "ReadMcpResource");
});

test("the attached body caps each item and the total", () => {
  const body = buildComposerContextBody([
    { label: "Big", text: "x".repeat(COMPOSER_CONTEXT_ITEM_MAX_CHARS + 100) },
    { label: "Empty", text: "" },
  ]);
  assert.match(body, /## Big\n\nx+\n\[truncated\]/u);
  assert.match(body, /## Empty\n\n\(no output\)/u);
  assert.ok(body.length < COMPOSER_CONTEXT_ITEM_MAX_CHARS + 2_000);
});

test("a message that is only !command is shell-only and says no answer was requested", () => {
  assert.equal(isShellOnlyComposerMessage("!ls -la"), true);
  assert.equal(isShellOnlyComposerMessage("  !git status  \n"), true);
  assert.equal(isShellOnlyComposerMessage("!ls\nwhich file is biggest?"), false);
  assert.equal(isShellOnlyComposerMessage("!ls", 1), false, "an attachment asks for an answer");
  assert.equal(isShellOnlyComposerMessage("! ls"), false);
  assert.equal(isShellOnlyComposerMessage("list files"), false);
  const body = buildComposerContextBody([{ label: "Output of `ls`", text: "a.txt" }], { shellOnly: true });
  assert.match(body, /^The user ran this shell command themselves from the composer/u);
  assert.match(body, /no answer was requested/u);
});

test("!! is private only as a whole one-line message; !! with more lines is plain text", () => {
  assert.equal(isPrivateShellComposerMessage("!!cat ~/.netrc"), true);
  assert.equal(isPrivateShellComposerMessage("  !!ls -la  "), true);
  assert.equal(isPrivateShellComposerMessage("!!ls", 1), false, "an attachment asks for an answer");
  assert.equal(isPrivateShellComposerMessage("!!ls\nexplain"), false);
  assert.equal(isPrivateShellComposerMessage("!! ls"), false);
  assert.equal(isPrivateShellComposerMessage("!ls"), false);
  assert.equal(isShellOnlyComposerMessage("!!ls"), false, "a private message is not a shared shell-only message");
  assert.deepEqual(parseComposerContextReferences("!!ls -la"), [
    { kind: "shell", index: 0, command: "ls -la", private: true },
  ]);
  // Not a command: the whole text goes to the model as typed.
  assert.deepEqual(parseComposerContextReferences("!!ls\nwhat is this?"), []);
});

function fakeRuntime(options: { deny?: string[]; registered?: string[]; taskType?: string } = {}) {
  const executed: Array<{ name: string; input: unknown }> = [];
  const attachments: Array<{ source: string; body: string }> = [];
  const notices: Array<{ source: string; text: string }> = [];
  const registered = new Set(options.registered ?? ["Bash", "WebFetch"]);
  const runtime = {
    config: { taskType: options.taskType },
    sessionId: "session-1",
    registry: { get: (name: string) => (registered.has(name) ? { name } : undefined) },
    mcpPort: undefined,
    initializeMcp: async () => {},
    scheduleTools: async () => ({ items: [], parallelGroups: [] }),
    emitToolScheduledEvents: async () => {},
    executeTools: async (calls: Array<{ id: string; name: string; input: unknown }>) => {
      const call = calls[0]!;
      executed.push({ name: call.name, input: call.input });
      if (options.deny?.includes(call.name)) {
        return {
          results: [{ toolCallId: call.id, toolName: call.name, success: false, error: { message: "The user declined." } }],
        };
      }
      return {
        results: [{ toolCallId: call.id, toolName: call.name, success: true, output: `output of ${call.name}` }],
      };
    },
    messageHistory: {
      addAttachment: (source: string, body: string) => attachments.push({ source, body }),
    },
    persistSyntheticUserNoticeForSession: async (notice: { source: string; text: string }) => {
      notices.push(notice);
    },
    logger: undefined,
  };
  return { runtime, executed, attachments, notices };
}

test("references run through the executor; denials become notes; the body is attached and persisted", async () => {
  const { runtime, executed, attachments, notices } = fakeRuntime({ deny: ["WebFetch"] });
  await injectComposerContextFromTurn.call(
    runtime as never,
    "!ls\nsee @https://example.com and @diff",
    { traceId: "t", spanId: "s" } as never,
    new AbortController().signal,
  );
  assert.deepEqual(
    executed.map((call) => call.name),
    ["Bash", "WebFetch", "Bash"],
  );
  assert.equal(attachments.length, 1);
  assert.equal(attachments[0]!.source, "composer_context");
  assert.match(attachments[0]!.body, /## Output of `ls`[^\n]*\n\noutput of Bash/u);
  assert.match(attachments[0]!.body, /## Content of https:\/\/example\.com\/[^\n]*\n\nNot run: The user declined\./u);
  assert.equal(notices[0]!.source, "composer_context");
  assert.equal(notices[0]!.text, attachments[0]!.body);
});

test("a private !!command runs through the executor but nothing joins the conversation", async () => {
  const { runtime, executed, attachments, notices } = fakeRuntime();
  await injectComposerContextFromTurn.call(
    runtime as never,
    "!!printf secret",
    { traceId: "t", spanId: "s" } as never,
    new AbortController().signal,
  );
  assert.equal(executed.length, 1);
  assert.equal(executed[0]!.name, "Bash");
  assert.equal((executed[0]!.input as { command: string }).command, "printf secret");
  assert.deepEqual(attachments, [], "no composer_context reminder");
  assert.deepEqual(notices, [], "no persisted model notice");
});

test("symbols, diagnostics and branch diffs go to the language server tools and git (specs/composer-context-references.md)", async () => {
  const refs = parseComposerContextReferences(
    "Fix @diagnostics in @diagnostics:src/app.ts, see @symbols:UserStore and @diff:main. Not @symbols:has space @symbols:$(x) @diff:--output=x",
  );
  assert.deepEqual(
    refs.map((ref) => ({ ...ref, index: undefined })),
    [
      { kind: "diagnostics", index: undefined },
      { kind: "diagnostics", path: "src/app.ts", index: undefined },
      { kind: "symbols", query: "UserStore", index: undefined },
      { kind: "branchDiff", ref: "main", index: undefined },
      { kind: "symbols", query: "has", index: undefined },
    ],
  );
  assert.deepEqual(parseComposerContextReferences("@symbols:x", new Set(["symbols"])).map((ref) => ref.kind), ["symbols"]);
  assert.equal(
    composerReferenceToolCall({ kind: "branchDiff", index: 0, ref: "origin/main" }).input.command,
    "git --no-pager diff --no-ext-diff --no-textconv 'origin/main...HEAD'",
  );
  const { runtime, executed, attachments } = fakeRuntime({ registered: ["Bash", "lsp_symbols", "lsp_diagnostics"] });
  await injectComposerContextFromTurn.call(
    runtime as never,
    "Why does @symbols:UserStore fail? @diagnostics:src/app.ts @diagnostics",
    { traceId: "t", spanId: "s" } as never,
    new AbortController().signal,
  );
  assert.deepEqual(executed, [
    { name: "lsp_symbols", input: { query: "UserStore" } },
    { name: "lsp_diagnostics", input: { file_path: "src/app.ts" } },
    { name: "lsp_diagnostics", input: {} },
  ]);
  assert.match(attachments[0]!.body, /## Workspace symbols matching UserStore[^\n]*\n\noutput of lsp_symbols/u);
  const noServer = fakeRuntime();
  await injectComposerContextFromTurn.call(noServer.runtime as never, "@symbols:A", {} as never, new AbortController().signal);
  assert.match(noServer.attachments[0]!.body, /Not run: the lsp_symbols tool is not available in this task\./u);
});

test("@rule:<name> reads the first existing rule file through Read (specs/scoped-rules.md)", async () => {
  assert.deepEqual(
    parseComposerContextReferences("Apply @rule:deploy.md and @rule:../etc/passwd and @rule:a..b").map((ref) => ({ ...ref, index: undefined })),
    [{ kind: "rule", name: "deploy", index: undefined }],
  );
  const { runtime, executed, attachments } = fakeRuntime({ registered: ["Read"] });
  const existing = new Set(["/work/.cursor/rules/deploy.mdc", "/work/.agents/rules/style.md"]);
  Object.assign(runtime, {
    workspaceRoot: "/work",
    fileSystemPort: {
      stat: async ({ path }: { path: string }) => {
        if (!existing.has(path)) throw Object.assign(new Error("missing"), { code: "not_found" });
        return { path, kind: "file", sizeBytes: 1 };
      },
    },
  });
  await injectComposerContextFromTurn.call(
    runtime as never,
    "Use @rule:deploy, @rule:style and @rule:nothing",
    { traceId: "t", spanId: "s" } as never,
    new AbortController().signal,
  );
  assert.deepEqual(executed, [
    { name: "Read", input: { file_path: "/work/.cursor/rules/deploy.mdc" } },
    { name: "Read", input: { file_path: "/work/.agents/rules/style.md" } },
  ]);
  assert.match(attachments[0]!.body, /## Rule deploy \(\/work\/\.cursor\/rules\/deploy\.mdc\)/u);
  assert.match(attachments[0]!.body, /Not found: no rule named nothing/u);
});

test("nothing runs without references, for subagents, or for tools the task does not offer", async () => {
  const plain = fakeRuntime();
  await injectComposerContextFromTurn.call(plain.runtime as never, "hello there", {} as never, new AbortController().signal);
  assert.deepEqual(plain.executed, []);
  assert.deepEqual(plain.attachments, []);

  const child = fakeRuntime({ taskType: "subagent_child" });
  await injectComposerContextFromTurn.call(child.runtime as never, "!rm -rf x", {} as never, new AbortController().signal);
  assert.deepEqual(child.executed, []);

  const noFetch = fakeRuntime({ registered: ["Bash"] });
  await injectComposerContextFromTurn.call(
    noFetch.runtime as never,
    "@https://example.com",
    {} as never,
    new AbortController().signal,
    [],
  );
  assert.deepEqual(noFetch.executed, []);
  assert.match(noFetch.attachments[0]!.body, /Not run: the WebFetch tool is not available/u);

  const disallowed = fakeRuntime();
  await injectComposerContextFromTurn.call(
    disallowed.runtime as never,
    "@diff",
    {} as never,
    new AbortController().signal,
    ["Bash"],
  );
  assert.deepEqual(disallowed.executed, []);
});
