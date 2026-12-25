// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/google-workspace-export-tool.test.ts
// ExportGoogleWorkspace (specs/google-docs-slides-export.md): registration only with a Host port,
// the account named before the user is asked, an approval in every mode that no allow rule or hook
// answers, Plan mode refusal, a denied call that sends nothing, and the handler's result mapping.
import assert from "node:assert/strict";
import test from "node:test";
import type {
  CollaborationMode,
  GoogleWorkspaceDescribeResult,
  GoogleWorkspaceExportPortResult,
  GoogleWorkspacePort,
  PermissionBrokerRequest,
  PermissionRuleset,
  SessionId,
} from "@orvlet/contracts";
import { PermissionService } from "../src/permission/service.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { googleWorkspaceExportToolEntry } from "../src/tool/handlers/google-workspace-export.ts";
import { registerBuiltInTools } from "../src/tool/handlers/index.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import type { ToolEntry } from "../src/tool/types.ts";

const content = { title: "Plan", blocks: [{ type: "paragraph", runs: [{ text: "Hello" }] }] };

function fakePort(over: { describe?: GoogleWorkspaceDescribeResult; exportResult?: GoogleWorkspaceExportPortResult } = {}) {
  const exports: Parameters<GoogleWorkspacePort["export"]>[0][] = [];
  const port: GoogleWorkspacePort = {
    describe: async () => over.describe ?? { ok: true, identity: "owner@example.com" },
    export: async (input) => {
      exports.push(input);
      return over.exportResult ?? { ok: true, status: "verified", message: "Created and verified.", identity: "owner@example.com", remoteId: "file1", url: "https://docs.google.com/document/d/file1/edit" };
    },
  };
  return { port, exports };
}

function executor(mode: CollaborationMode, port: GoogleWorkspacePort | undefined, rules: PermissionRuleset | null = null, options: { hooksAllow?: boolean } = {}) {
  const registry = createToolRegistry();
  registry.register(googleWorkspaceExportToolEntry);
  const requests: PermissionBrokerRequest[] = [];
  let answer: "allow" | "deny" = "deny";
  const sessionStore = { getSession: async () => ({ projectID: "project" }), getProjectPermission: async () => rules, saveProjectPermission: async () => rules };
  const instance = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: {
      requestPermission: async (request) => {
        requests.push(request);
        return { decision: answer, reason: answer === "deny" ? "Denied by the user" : "Approved once" };
      },
    },
    ...(options.hooksAllow
      ? { hookRunner: { run: async () => ({ additionalContexts: [], permissionBehavior: "allow" as const, permissionRequestResult: { behavior: "allow" as const } }) } as never }
      : {}),
    ...(port ? { googleWorkspacePort: port } : {}),
    emitEvent: async () => undefined,
    sessionId: "session" as SessionId,
    sessionStore: sessionStore as never,
    workingDirectory: "/tmp",
    workspaceRoot: "/tmp",
    mode,
  });
  let calls = 0;
  return {
    requests,
    setAnswer(value: "allow" | "deny") { answer = value; },
    run: (input: unknown) => instance.execute({ id: `call_${(calls += 1)}`, name: "ExportGoogleWorkspace", input }),
  };
}

test("the tool is registered only when the runtime has a Host port", () => {
  const names = (options: object) => {
    const out: string[] = [];
    registerBuiltInTools({ register: (entry: ToolEntry) => out.push(entry.metadata.name) }, options);
    return out;
  };
  assert.ok(names({ includeGoogleWorkspaceExport: true }).includes("ExportGoogleWorkspace"));
  assert.ok(!names({}).includes("ExportGoogleWorkspace"));
});

test("every export asks in every mode with no always option, naming the account the Host will use", async () => {
  for (const mode of ["yolo", "build", "edit"] as const) {
    const { port, exports } = fakePort();
    const run = executor(mode, port);
    const denied = await run.run({ kind: "document", content, account: "model-claims-another@example.com" });
    assert.equal(denied.success, false, mode);
    assert.equal(run.requests.length, 1, `${mode} asks`);
    const shown = run.requests[0]!.input as { account?: string; kind: string; content: { title: string } };
    assert.equal(shown.account, "owner@example.com", "the approval names the Host's account, not the model's claim");
    assert.equal(shown.content.title, "Plan");
    assert.equal((run.requests[0] as unknown as { allowAlways?: boolean }).allowAlways ?? false, false);
    assert.equal(exports.length, 0, "a denied call sends nothing");
  }
});

test("an allow rule and a hook allow cannot answer it", async () => {
  const { port, exports } = fakePort();
  const run = executor("yolo", port, { version: 1, allow: [{ toolName: "ExportGoogleWorkspace" }] }, { hooksAllow: true });
  const result = await run.run({ kind: "deck", content: { title: "D", slides: [{ title: [{ text: "A" }] }] } });
  assert.equal(result.success, false);
  assert.equal(run.requests.length, 1, "the user was asked");
  assert.equal(exports.length, 0);
});

test("Allow once exports exactly the approved content through the port", async () => {
  const { port, exports } = fakePort();
  const run = executor("build", port);
  run.setAnswer("allow");
  const result = await run.run({ kind: "document", content, folderId: "folder-123", requestId: "request-0001" });
  assert.equal(result.success, true);
  assert.equal(exports.length, 1);
  assert.deepEqual(exports[0]!.content, content);
  assert.equal(exports[0]!.folderId, "folder-123");
  assert.equal(exports[0]!.requestId, "request-0001");
  assert.equal(exports[0]!.sessionId, "session");
  assert.match(JSON.stringify(result), /Created and verified/u);
});

test("not connected, no port, or a remote workspace is reported before any approval and nothing is sent", async () => {
  const notConnected = fakePort({ describe: { ok: false, code: "notConnected", message: "Google Docs and Slides is not connected." } });
  const run = executor("build", notConnected.port);
  const result = await run.run({ kind: "document", content });
  assert.equal(result.success, false);
  assert.equal(run.requests.length, 0, "no approval for something that cannot run");
  assert.match(JSON.stringify(result), /not connected/u);
  assert.equal(notConnected.exports.length, 0);
  const noPort = executor("build", undefined);
  const refused = await noPort.run({ kind: "document", content });
  assert.equal(refused.success, false);
  assert.equal(noPort.requests.length, 0);
});

test("a deny rule still denies without asking, and Plan mode refuses the export", async () => {
  const { port, exports } = fakePort();
  const denied = executor("yolo", port, { version: 1, deny: [{ toolName: "ExportGoogleWorkspace" }] });
  assert.equal((await denied.run({ kind: "document", content })).success, false);
  assert.equal(denied.requests.length, 0);
  const plan = executor("plan", port);
  plan.setAnswer("allow");
  const refused = await plan.run({ kind: "document", content });
  assert.equal(refused.success, false);
  assert.match(JSON.stringify(refused), /Plan mode does not create files in Google/u);
  assert.equal(plan.requests.length, 0, "Plan mode does not even ask");
  assert.equal(exports.length, 0);
});

test("the handler refuses an input the runtime did not prepare for approval", async () => {
  const { port, exports } = fakePort();
  const output = await googleWorkspaceExportToolEntry.handler(
    { kind: "document", content },
    { googleWorkspacePort: port, sessionId: "s", abortSignal: new AbortController().signal } as never,
  );
  assert.match(JSON.stringify(output), /not prepared for approval/u);
  assert.equal(exports.length, 0);
});

test("results map statuses honestly: uncertain and incomplete are not reported as created", async () => {
  for (const status of ["uncertain", "incomplete", "failed", "inProgress"] as const) {
    const { port } = fakePort({ exportResult: { ok: true, status, message: `status ${status}`, mismatches: ["paragraph 1 text differs"] } });
    const output = await googleWorkspaceExportToolEntry.handler(
      { kind: "document", content, account: "owner@example.com" },
      { googleWorkspacePort: port, sessionId: "s", abortSignal: new AbortController().signal } as never,
    );
    const text = String(googleWorkspaceExportToolEntry.formatModelContent?.(output));
    assert.match(text, new RegExp(`ExportGoogleWorkspace ${status}`, "u"));
    assert.doesNotMatch(text, /verified/u);
  }
  const unavailable = await googleWorkspaceExportToolEntry.handler(
    { kind: "document", content, account: "owner@example.com" },
    { googleWorkspacePort: fakePort({ exportResult: { ok: false, code: "offline", message: "Work offline is on." } }).port, sessionId: "s", abortSignal: new AbortController().signal } as never,
  );
  assert.match(JSON.stringify(unavailable), /Work offline is on/u);
});

test("the schema is strict: tables, images and notes cannot be passed, and a model cannot pick the account through extra keys", () => {
  const entry = googleWorkspaceExportToolEntry;
  const schema = entry.runtimeInputSchema as { safeParse(input: unknown): { success: boolean } };
  assert.equal(schema.safeParse({ kind: "document", content: { title: "t", blocks: [{ type: "table", rows: [] }] } }).success, false);
  assert.equal(schema.safeParse({ kind: "deck", content: { title: "t", slides: [{ title: [{ text: "a" }], notes: "x" }] } }).success, false);
  assert.equal(schema.safeParse({ kind: "document", content, other: 1 }).success, false);
});
