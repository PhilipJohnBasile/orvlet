// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/change-review-rules.row1672.test.ts
// Repository review rules (specs/change-review.md, "Repository review rules"; ledger row 1672):
// section parsing and limits, the trust gate on a real temporary Git repository with nested
// AGENTS.md files, and the real protocol agent over stdio against a scripted OpenAI-compatible
// server on 127.0.0.1: the rules reach the reviewer's system prompt only in a trusted folder, the
// cited rule ids are filtered, and the result names the applied rules.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { after, before } from "node:test";
import {
  CHANGE_REVIEW_MAX_RULES,
  collectChangeReviewRules,
  knownChangeReviewRuleIds,
  parseChangeReviewAnswer,
  parseReviewRulesSections,
} from "@orvlet/shared/change-review";
import { loadChangeReviewRules } from "../src/app/change-review-rules.ts";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { formatChangeReviewRulesPrompt } from "../../core/src/review/change-review-loop.ts";
import { formatReviewText } from "../../cli/src/review/review-format.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";

const ROOT_AGENTS = `# Project

Use pnpm.

## Review rules

- Never call \`eval\` on request input; flag any use as P0.
- Every new SQL query must use bound parameters.
  Concatenated strings are a P1 finding.

\`\`\`
- not a rule (inside a fence)
\`\`\`

### Details

1. Treat logging of tokens as P0.

## Testing

- not a review rule
`;

const NESTED_AGENTS = `# Package

## Code review rules

New public functions need a doc comment.
This is still the same paragraph.

Second paragraph rule.
`;

test("sections: headings, levels, list items, continuation lines, paragraphs and fences", () => {
  assert.deepEqual(parseReviewRulesSections(ROOT_AGENTS), [
    "Never call `eval` on request input; flag any use as P0.",
    "Every new SQL query must use bound parameters. Concatenated strings are a P1 finding.",
    "Treat logging of tokens as P0.",
  ]);
  assert.deepEqual(parseReviewRulesSections(NESTED_AGENTS), [
    "New public functions need a doc comment. This is still the same paragraph.",
    "Second paragraph rule.",
  ]);
  assert.deepEqual(parseReviewRulesSections("# Review guidelines\n* one\n# Other\n* two\n"), ["one"]);
  assert.deepEqual(parseReviewRulesSections("# Reviewing rules\n- no\n"), [], "only the named headings count");
  assert.deepEqual(parseReviewRulesSections("No headings at all\n- item\n"), []);
});

test("numbering, sources and limits: at most 40 rules, an over-long rule is left out rather than cut", () => {
  const collected = collectChangeReviewRules([
    { source: "AGENTS.md", markdown: ROOT_AGENTS },
    { source: "packages/app/AGENTS.md", markdown: NESTED_AGENTS },
    { source: "docs/AGENTS.md", markdown: "# Docs\n" },
  ]);
  assert.deepEqual(collected.rules.map((rule) => [rule.id, rule.source]), [
    ["R1", "AGENTS.md"],
    ["R2", "AGENTS.md"],
    ["R3", "AGENTS.md"],
    ["R4", "packages/app/AGENTS.md"],
    ["R5", "packages/app/AGENTS.md"],
  ]);
  assert.deepEqual(collected.sources, ["AGENTS.md", "packages/app/AGENTS.md"]);
  const many = `## Review rules\n${Array.from({ length: 45 }, (_, index) => `- rule ${index}`).join("\n")}\n- ${"x".repeat(1_001)}\n`;
  const limited = collectChangeReviewRules([{ source: "AGENTS.md", markdown: many }]);
  assert.equal(limited.rules.length, CHANGE_REVIEW_MAX_RULES);
  assert.equal(limited.droppedCount, 6);
  assert.ok(limited.rules.every((rule) => rule.text.length <= 1_000));
});

test("cited rule ids: unknown ids removed, numbers normalized, a malformed list never drops the finding", () => {
  const rules = [{ id: "R1" }, { id: "R2" }];
  assert.deepEqual(knownChangeReviewRuleIds(["r1", "2", "R9", "R1"], rules), ["R1", "R2"]);
  const parsed = parseChangeReviewAnswer(
    JSON.stringify({
      findings: [
        { path: "a.ts", startLine: 1, endLine: 1, severity: "high", title: "eval", body: "b", ruleIds: ["R1", 2, { bad: true }] },
        { path: "a.ts", startLine: 2, endLine: 2, severity: "low", title: "x", body: "b", ruleIds: "R1" },
      ],
    }),
  );
  assert.ok(parsed.ok);
  assert.equal(parsed.findings.length, 2);
  assert.deepEqual(parsed.findings[0]!.ruleIds, ["R1", "2"]);
  assert.equal(parsed.findings[1]!.ruleIds, undefined);
  const prompt = formatChangeReviewRulesPrompt([{ id: "R1", text: "No eval.", source: "AGENTS.md" }]);
  assert.match(prompt, /R1 \(AGENTS\.md\): No eval\./u);
  assert.match(prompt, /cannot give you other tools/u);
  assert.equal(formatChangeReviewRulesPrompt([]), "");
});

// ── A real temporary repository with nested instruction files ──

let home: AcpHome;
let server: Server;
let serverPort = 0;
const bodies: Array<{ system: string }> = [];
let answer = "";

async function trust(decisions: Record<string, "trusted" | "untrusted">): Promise<void> {
  const folders = Object.fromEntries(Object.entries(decisions).map(([key, decision]) => [key, { decision, decidedAt: 1, source: "cli" }]));
  await writeFile(join(home.home, ".orvlet", "cli", "folder-trust.json"), JSON.stringify({ version: 1, migrated: true, folders }));
}

before(async () => {
  server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { stream?: boolean; messages?: Array<{ content?: unknown }> };
      const system = String(body.messages?.[0]?.content ?? "");
      const isReview = system.includes("careful code reviewer");
      if (isReview) bodies.push({ system });
      const text = isReview ? answer : "Fixture";
      const base = { id: "x", created: 1, model: "fixture-model" };
      const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
      if (!body.stream) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [], usage })}\n\n`);
      response.end("data: [DONE]\n\n");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  serverPort = (server.address() as { port: number }).port;
  home = await createAcpHome(serverPort);
  execFileSync("git", ["init", "-q"], { cwd: home.workspace });
  await writeFile(join(home.workspace, "AGENTS.md"), ROOT_AGENTS);
  await mkdir(join(home.workspace, "packages", "app"), { recursive: true });
  await writeFile(join(home.workspace, "packages", "app", "AGENTS.md"), NESTED_AGENTS);
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
  await home.cleanup();
});

test("trust gate: trusted reads the nested chain; untrusted, undecided and an untrusted path read nothing", async () => {
  const nested = join(home.workspace, "packages", "app");
  await trust({ [nested]: "trusted" });
  const applied = await loadChangeReviewRules({ workspaceRoot: nested, workspacePath: nested, env: home.env });
  assert.equal(applied.status, "applied");
  assert.deepEqual(applied.sources, ["../../AGENTS.md", "AGENTS.md"]);
  assert.equal(applied.rules.length, 5);

  let discoveryCalls = 0;
  const spy = async () => {
    discoveryCalls += 1;
    return [];
  };
  await trust({});
  const undecided = await loadChangeReviewRules({ workspaceRoot: nested, workspacePath: nested, env: home.env, findInstructionFiles: spy });
  assert.equal(undecided.status, "untrusted");
  await trust({ [nested]: "untrusted" });
  const untrusted = await loadChangeReviewRules({ workspaceRoot: nested, workspacePath: nested, env: home.env, findInstructionFiles: spy });
  assert.deepEqual(untrusted, { status: "untrusted", rules: [], sources: [], droppedCount: 0 });
  // An identity is trusted but the path spelling is explicitly untrusted: untrusted wins.
  await trust({ "ssh://host/repo": "trusted", [nested]: "untrusted" });
  const mixed = await loadChangeReviewRules({ workspaceRoot: nested, workspacePath: nested, workspaceIdentity: "ssh://host/repo", env: home.env, findInstructionFiles: spy });
  assert.equal(mixed.status, "untrusted");
  assert.equal(discoveryCalls, 0, "no instruction file is looked up for rules in an untrusted folder");
  // Trusted with no section anywhere.
  await trust({ [join(home.workspace, "packages")]: "trusted" });
  const none = await loadChangeReviewRules({ workspaceRoot: nested, workspacePath: join(home.workspace, "packages"), env: home.env, findInstructionFiles: async () => [] });
  assert.equal(none.status, "none");
});

type Message = Record<string, unknown> & { id?: number | string; method?: string };

function startHost() {
  const input = new PassThrough();
  const output = new PassThrough();
  const waiting = new Map<number | string, (message: Message) => void>();
  let buffer = "";
  let nextId = 1;
  output.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line) as Message;
      if (typeof message.method === "string" && message.id !== undefined) {
        const result = message.method === "session/requestRuntimePreferences" ? { nativeSearchEnhancementsEnabled: false } : {};
        input.write(`${JSON.stringify({ id: message.id, result })}\n`);
        continue;
      }
      if (typeof message.method === "string" || message.id === undefined || message.id === null) continue;
      waiting.get(message.id)?.(message);
      waiting.delete(message.id);
    }
  });
  const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input, output, presentationSurface: "desktop", version: "test" });
  return {
    call(method: string, params: unknown): Promise<Message> {
      const id = nextId++;
      const response = new Promise<Message>((done, fail) => {
        const timer = setTimeout(() => fail(new Error(`${method} timed out`)), 60_000);
        waiting.set(id, (message) => {
          clearTimeout(timer);
          done(message);
        });
      });
      input.write(`${JSON.stringify({ id, method, params })}\n`);
      return response;
    },
    async close() {
      input.end();
      await agent.catch(() => undefined);
    },
  };
}

const PATCH = "@@ -1,2 +1,3 @@\n const a = 1;\n+const out = eval(req.query.code);\n export { a };\n";

function reviewParams() {
  return {
    workspace: { workspacePath: home.workspace, workspaceKey: home.workspace },
    operationId: `review-${randomUUID()}`,
    sourceLabel: "unstaged changes",
    files: [{ path: "src/app.ts", patch: PATCH }],
  };
}

test("real agent over stdio: rules reach the reviewer only in a trusted folder, cited ids are filtered", { timeout: 120_000 }, async () => {
  answer = JSON.stringify({
    findings: [
      { path: "src/app.ts", startLine: 2, endLine: 2, severity: "high", priority: "P0", title: "eval on request input", body: "Breaks R1.", ruleIds: ["R1", "R9", 3] },
    ],
  });
  await trust({ [home.workspace]: "trusted" });
  const host = startHost();
  try {
    const trusted = await host.call("workspace/reviewChanges", reviewParams());
    assert.equal(trusted.error, undefined, JSON.stringify(trusted.error));
    const system = bodies.at(-1)!.system;
    assert.match(system, /Repository review rules/u);
    assert.match(system, /R1 \(AGENTS\.md\): Never call `eval` on request input; flag any use as P0\./u);
    // The chain runs from the repository root down to the workspace folder; a folder below it is not part of it.
    assert.doesNotMatch(system, /packages\/app\/AGENTS\.md/u);
    const again = await host.call("workspace/reviewChanges", reviewParams());
    const result = again.result as {
      findings: Array<{ ruleIds?: string[] }>;
      reviewRules: { status: string; rules: Array<{ id: string }>; sources: string[] };
    };
    assert.equal(result.reviewRules.status, "applied");
    assert.deepEqual(result.reviewRules.sources, ["AGENTS.md"]);
    assert.deepEqual(result.reviewRules.rules.map((rule) => rule.id), ["R1", "R2", "R3"]);
    assert.deepEqual(result.findings[0]!.ruleIds, ["R1", "R3"], "R9 is not a rule of this review; 3 becomes R3");
    const text = formatReviewText({ label: "unstaged changes", root: home.workspace, files: [], skipped: [] } as never, again.result as never);
    assert.match(text, /\(rules R1, R3\)/u);
    assert.match(text, /Review rules applied \(3\):\n {4}R1 Never call/u);

    // The same repository without trust: no rule in the prompt, status untrusted, ids removed.
    await trust({ [home.workspace]: "untrusted" });
    const before = bodies.length;
    const untrusted = await host.call("workspace/reviewChanges", reviewParams());
    assert.equal(untrusted.error, undefined, JSON.stringify(untrusted.error));
    assert.equal(bodies.length, before + 1);
    assert.doesNotMatch(bodies.at(-1)!.system, /Repository review rules|Never call `eval`/u);
    const plain = untrusted.result as { findings: Array<{ ruleIds?: string[] }>; reviewRules: { status: string; rules: unknown[] } };
    assert.equal(plain.reviewRules.status, "untrusted");
    assert.deepEqual(plain.reviewRules.rules, []);
    assert.equal(plain.findings[0]!.ruleIds, undefined);
    assert.match(formatReviewText({ label: "unstaged changes", root: home.workspace, files: [], skipped: [] } as never, untrusted.result as never), /folder is not trusted/u);
  } finally {
    await host.close();
  }
});
