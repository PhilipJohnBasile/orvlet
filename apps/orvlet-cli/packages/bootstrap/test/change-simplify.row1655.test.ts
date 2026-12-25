// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/change-simplify.row1655.test.ts
// Simplify changes (specs/simplify-changes.md; ledger row 1655): the answer parser, validation of
// proposals against a real temporary repository, and the real protocol agent over stdio against a
// scripted OpenAI-compatible model on 127.0.0.1 (`mode: "simplify"`), including parallel reviewers.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { applyChangeSimplifyEdit, parseChangeSimplifyAnswer } from "@orvlet/shared/change-review";
import { validateSimplifyProposals } from "../../core/src/runtime/change-simplify.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";
import { startProtocolHost, startScriptedModel, type ScriptedModel } from "./review-protocol-harness.ts";

const APP = `export function formatName(first: string, last: string): string {
  return \`\${first} \${last}\`.trim();
}

export function formatFullName(first: string, last: string): string {
  return \`\${first} \${last}\`.trim();
}

export function greet(first: string, last: string): string {
  return "Hello " + formatFullName(first, last);
}
`;
const OTHER = "export const untouched = 1;\n";
const DUPLICATE_REMOVAL = {
  path: "src/app.ts",
  kind: "duplication",
  title: "Remove the duplicate formatFullName helper",
  body: "formatFullName repeats formatName; greet can call formatName.",
  search: "export function formatFullName(first: string, last: string): string {\n  return `${first} ${last}`.trim();\n}\n\n",
  replace: "",
};

test("answer parsing: fences, kinds, unchanged and invalid edits dropped", () => {
  const parsed = parseChangeSimplifyAnswer(
    "I looked.\n```json\n" +
      JSON.stringify({
        edits: [
          { ...DUPLICATE_REMOVAL, kind: "Duplication" },
          { path: "src/app.ts", kind: "weird", title: "t", search: "a", replace: "b" },
          { path: "src/app.ts", title: "same", search: "x", replace: "x" },
          { path: "src/app.ts", title: "no search", replace: "y" },
        ],
        summary: "One duplicate.",
      }) +
      "\n```",
  );
  assert.ok(parsed.ok);
  assert.equal(parsed.edits.length, 2);
  assert.equal(parsed.edits[0]!.kind, "duplication");
  assert.equal(parsed.edits[1]!.kind, "other");
  assert.equal(parsed.droppedCount, 2);
  assert.equal(parsed.summary, "One duplicate.");
  assert.equal(parseChangeSimplifyAnswer('{"findings":[]}').ok, false);
  assert.deepEqual(applyChangeSimplifyEdit("a b a", { search: "a", replace: "c" }), { ok: false, reason: "ambiguous" });
  assert.deepEqual(applyChangeSimplifyEdit("one\ntwo\nthree\n", { search: "two\n", replace: "" }), { ok: true, text: "one\nthree\n", startLine: 2, endLine: 2 });
});

let home: AcpHome;
let model: ScriptedModel;

before(async () => {
  model = await startScriptedModel((system) => system.includes("simplifies a set of changes") || system.includes("careful code reviewer"));
  home = await createAcpHome(model.port);
  await mkdir(join(home.workspace, "src"), { recursive: true });
  await writeFile(join(home.workspace, "src", "app.ts"), APP);
  await writeFile(join(home.workspace, "src", "other.ts"), OTHER);
  await writeFile(join(home.home, "outside.ts"), "secret outside\n");
  await symlink(join(home.home, "outside.ts"), join(home.workspace, "src", "link.ts"));
});

after(async () => {
  await model.close();
  await home.cleanup();
});

test("validation on real files: only changed files, inside the project, exact and unique search text", async () => {
  const read = async (path: string) => {
    if (path === "src/link.ts") return { error: "outside-project" as const };
    try {
      return { text: await readFile(join(home.workspace, path), "utf8") };
    } catch {
      return { error: "unreadable" as const };
    }
  };
  const validated = await validateSimplifyProposals({
    proposals: [
      { ...DUPLICATE_REMOVAL, kind: "duplication" },
      { path: "src/other.ts", kind: "dead-code", title: "x", body: "", search: "untouched", replace: "gone" },
      { path: "src/link.ts", kind: "other", title: "x", body: "", search: "secret", replace: "" },
      { path: "./src/app.ts", kind: "other", title: "missing", body: "", search: "notInTheFile()", replace: "" },
      { path: "src/app.ts", kind: "other", title: "ambiguous", body: "", search: "return `${first} ${last}`.trim();", replace: "" },
      { path: "src/missing.ts", kind: "other", title: "unreadable", body: "", search: "a", replace: "b" },
    ],
    changedPaths: ["src/app.ts", "src/link.ts", "src/missing.ts"],
    readFile: read,
    idPrefix: "s",
  });
  assert.deepEqual(validated.dropped.map((entry) => entry.reason), ["outside-changes", "outside-project", "not-found", "ambiguous", "unreadable"]);
  assert.equal(validated.edits.length, 1);
  const edit = validated.edits[0]!;
  assert.equal(edit.id, "s1");
  assert.equal(edit.startLine, 5);
  assert.equal(edit.endLine, 8, "the search text ends with the blank line after the function");
  assert.match(edit.patch, /^-export function formatFullName/mu);
});

const PATCH = "@@ -1,3 +1,11 @@\n export function formatName(first: string, last: string): string {\n   return `${first} ${last}`.trim();\n }\n+\n+export function formatFullName(first: string, last: string): string {\n+  return `${first} ${last}`.trim();\n+}\n";

function params(extra: Record<string, unknown> = {}) {
  return {
    workspace: { workspacePath: home.workspace, workspaceKey: home.workspace },
    operationId: `simplify-${randomUUID()}`,
    sourceLabel: "unstaged changes",
    files: [{ path: "src/app.ts", patch: PATCH }],
    mode: "simplify",
    ...extra,
  };
}

test("real agent over stdio: mode simplify returns validated edits and writes nothing", { timeout: 120_000 }, async () => {
  model.answer = JSON.stringify({
    edits: [
      DUPLICATE_REMOVAL,
      { path: "src/other.ts", kind: "dead-code", title: "Not a changed file", search: "untouched", replace: "" },
      { path: "src/app.ts", kind: "complexity", title: "Hallucinated", search: "function doesNotExist()", replace: "" },
    ],
    summary: "Remove one duplicate helper.",
  });
  const host = startProtocolHost({ cwd: home.workspace, env: home.env });
  try {
    const response = await host.call("workspace/reviewChanges", params());
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    const result = response.result as { findings: unknown[]; simplifyEdits: Array<{ path: string; kind: string; patch: string; startLine: number }>; droppedCount: number; summary?: string; reviewRules?: unknown };
    assert.match(model.systems.at(-1)!, /simplifies a set of changes/u);
    assert.deepEqual(result.findings, []);
    assert.equal(result.simplifyEdits.length, 1);
    assert.equal(result.simplifyEdits[0]!.path, "src/app.ts");
    assert.equal(result.simplifyEdits[0]!.kind, "duplication");
    assert.equal(result.droppedCount, 2);
    assert.equal(result.summary, "Remove one duplicate helper.");
    assert.equal(result.reviewRules, undefined, "review rules are not loaded for simplify");
    // The reviewer was offered only the read-only review tools.
    const tools = ((model.bodies.at(-1)!.tools ?? []) as Array<{ function?: { name?: string } }>).map((tool) => tool.function?.name);
    assert.ok(tools.every((name) => ["Read", "Grep", "Glob"].includes(String(name)) || String(name).startsWith("lsp_")), JSON.stringify(tools));
    assert.equal(await readFile(join(home.workspace, "src", "app.ts"), "utf8"), APP, "the agent never writes");
    assert.equal(await readFile(join(home.workspace, "src", "other.ts"), "utf8"), OTHER);
  } finally {
    await host.close();
  }
});

test("parallel reviewers on chosen models: the same edit from two reviewers appears once", { timeout: 120_000 }, async () => {
  model.answer = JSON.stringify({ edits: [DUPLICATE_REMOVAL] });
  const host = startProtocolHost({ cwd: home.workspace, env: home.env });
  try {
    const before = model.bodies.length;
    const response = await host.call(
      "workspace/reviewChanges",
      params({ reviewers: [{ focus: "general", modelSelection: { providerId: "fixture", modelId: "fixture-model" } }, { focus: "general" }] }),
    );
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    const result = response.result as { simplifyEdits: unknown[]; requestCount: number };
    assert.equal(model.bodies.length - before, 2, "two reviewers ran");
    assert.equal(result.simplifyEdits.length, 1);
    assert.equal(result.requestCount, 2);
  } finally {
    await host.close();
  }
});
