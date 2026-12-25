// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/google-workspace-edit-tools.row1657.test.ts
// ReadGoogleSelection / ProposeGoogleEdit / ApplyGoogleEdit (specs/google-workspace-in-place-edit.md,
// row 1657): registration only with a Host edit port, read and propose without approval, apply asking
// in every mode with no always option that no allow rule or hook answers, the Host's proposal replacing
// the model's, an unknown or replaced digest refused before asking, Plan mode refusal, and the
// approved diff forwarded so the Host applies only what the card showed.
import assert from "node:assert/strict";
import test from "node:test";
import type {
  CollaborationMode,
  GoogleWorkspaceEditPortResult,
  GoogleWorkspaceEditRequest,
  GoogleWorkspacePort,
  PermissionBrokerRequest,
  PermissionRuleset,
  SessionId,
} from "@orvlet/contracts";
import { PermissionService } from "../src/permission/service.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { applyGoogleEditToolEntry, googleWorkspaceEditToolEntries } from "../src/tool/handlers/google-workspace-edit.ts";
import { registerBuiltInTools } from "../src/tool/handlers/index.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import type { ToolEntry } from "../src/tool/types.ts";

const DIGEST = "a".repeat(64);
const hostProposal = {
  proposalDigest: DIGEST,
  kind: "document" as const,
  fileId: "doc1657aaaaaaaaaaaaaa",
  title: "Plan",
  account: "owner@example.com",
  basedOn: "rev-1",
  diff: [{ location: "Paragraph 2", before: "Old second paragraph.", after: "A clearer second paragraph." }],
};

function fakePort(answer: (request: GoogleWorkspaceEditRequest) => GoogleWorkspaceEditPortResult | undefined = () => undefined) {
  const calls: (GoogleWorkspaceEditRequest & { sessionId: string })[] = [];
  const port: GoogleWorkspacePort = {
    describe: async () => ({ ok: true, identity: "owner@example.com" }),
    export: async () => ({ ok: false, code: "unavailable", message: "unused" }),
    edit: async (input) => {
      const { abortSignal: _signal, ...request } = input;
      calls.push(request);
      const custom = answer(request);
      if (custom) return custom;
      if (request.action === "read") return { ok: true, action: "read", read: { kind: "document", fileId: hostProposal.fileId, title: "Plan", revision: "rev-1", items: [{ location: "Paragraph 2", text: "Old second paragraph.", paragraph: 2 }] } };
      if (request.action === "propose" || request.action === "describe") return { ok: true, action: request.action, proposal: hostProposal };
      return { ok: true, action: "apply", applied: { revision: "rev-2", readbackMatches: true } };
    },
  };
  return { port, calls };
}

function executor(mode: CollaborationMode, port: GoogleWorkspacePort | undefined, rules: PermissionRuleset | null = null, options: { hooksAllow?: boolean } = {}) {
  const registry = createToolRegistry();
  for (const entry of googleWorkspaceEditToolEntries) registry.register(entry);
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
    setAnswer(value: "allow" | "deny") {
      answer = value;
    },
    run: (name: string, input: unknown) => instance.execute({ id: `call_${(calls += 1)}`, name, input }),
  };
}

const link = "https://docs.google.com/document/d/doc1657aaaaaaaaaaaaaa/edit";

test("the three tools are registered only when the runtime has a Host edit port", () => {
  const names = (options: object) => {
    const out: string[] = [];
    registerBuiltInTools({ register: (entry: ToolEntry) => out.push(entry.metadata.name) }, options);
    return out;
  };
  const withEdit = names({ includeGoogleWorkspaceEdit: true });
  for (const name of ["ReadGoogleSelection", "ProposeGoogleEdit", "ApplyGoogleEdit"]) {
    assert.ok(withEdit.includes(name), name);
    assert.ok(!names({ includeGoogleWorkspaceExport: true }).includes(name), `${name} needs includeGoogleWorkspaceEdit`);
  }
});

test("reading and proposing run without an approval and write nothing", async () => {
  const { port, calls } = fakePort();
  const run = executor("build", port);
  const read = await run.run("ReadGoogleSelection", { file: link, paragraphs: { from: 2, to: 2 } });
  assert.equal(read.success, true, JSON.stringify(read));
  const proposed = await run.run("ProposeGoogleEdit", { file: link, paragraphs: { from: 2, to: 2 }, edits: { paragraphs: [{ paragraph: 2, text: "A clearer second paragraph." }] } });
  assert.equal(proposed.success, true, JSON.stringify(proposed));
  assert.equal(run.requests.length, 0, "no approval for reading or proposing");
  assert.deepEqual(calls.map((call) => call.action), ["read", "propose"]);
  assert.deepEqual((calls[0] as { paragraphs?: unknown }).paragraphs, { from: 2, to: 2 });
  assert.match(JSON.stringify(proposed), new RegExp(DIGEST, "u"));
  assert.match(String(applyGoogleEditToolEntry.formatModelContent?.({ status: "applied", message: "ok" })), /ApplyGoogleEdit applied/u);
});

test("apply asks in every mode with no always option, showing the Host's proposal, and Deny sends nothing", async () => {
  for (const mode of ["yolo", "build", "edit"] as const) {
    const { port, calls } = fakePort();
    const run = executor(mode, port);
    const forged = { ...hostProposal, diff: [{ location: "Paragraph 9", before: "", after: "model says this" }] };
    const { proposalDigest: _digest, ...forgedView } = forged;
    const denied = await run.run("ApplyGoogleEdit", { proposalDigest: DIGEST, proposal: forgedView });
    assert.equal(denied.success, false, mode);
    assert.equal(run.requests.length, 1, `${mode} asks`);
    const shown = run.requests[0]!.input as { proposalDigest: string; proposal: { diff: unknown; account: string } };
    assert.equal(shown.proposalDigest, DIGEST);
    assert.deepEqual(shown.proposal.diff, hostProposal.diff, "the card shows the Host's diff, not the model's");
    assert.equal(shown.proposal.account, "owner@example.com");
    assert.equal((run.requests[0] as unknown as { allowAlways?: boolean }).allowAlways ?? false, false);
    assert.deepEqual(calls.map((call) => call.action), ["describe"], "a denied apply sends nothing");
  }
});

test("an allow rule and a hook allow cannot answer it; Allow once forwards the approved diff", async () => {
  const { port, calls } = fakePort();
  const ruled = executor("yolo", port, { version: 1, allow: [{ toolName: "ApplyGoogleEdit" }] }, { hooksAllow: true });
  const blocked = await ruled.run("ApplyGoogleEdit", { proposalDigest: DIGEST });
  assert.equal(blocked.success, false);
  assert.equal(ruled.requests.length, 1, "the user was asked despite the rule and hook");
  assert.equal(calls.filter((call) => call.action === "apply").length, 0);

  const allowed = executor("build", port);
  allowed.setAnswer("allow");
  const result = await allowed.run("ApplyGoogleEdit", { proposalDigest: DIGEST });
  assert.equal(result.success, true, JSON.stringify(result));
  const apply = calls.find((call) => call.action === "apply") as { proposalDigest: string; shownDiff: unknown; sessionId: string } | undefined;
  assert.ok(apply);
  assert.equal(apply.proposalDigest, DIGEST);
  assert.deepEqual(apply.shownDiff, hostProposal.diff, "the Host receives exactly what the card showed");
  assert.equal(apply.sessionId, "session");
  assert.match(JSON.stringify(result), /applied/u);
});

test("a replaced or unknown proposal is refused before any approval; Plan mode refuses apply but may read", async () => {
  const { port, calls } = fakePort((request) =>
    request.action === "describe" ? { ok: false, code: "superseded", message: "This proposal is not current. Nothing was changed. Propose the edit again." } : undefined,
  );
  const run = executor("build", port);
  run.setAnswer("allow");
  const refused = await run.run("ApplyGoogleEdit", { proposalDigest: DIGEST });
  assert.equal(refused.success, false);
  assert.equal(run.requests.length, 0, "no approval for a proposal the Host does not hold");
  assert.match(JSON.stringify(refused), /not current/u);
  assert.equal(calls.filter((call) => call.action === "apply").length, 0);

  const plan = executor("plan", fakePort().port);
  plan.setAnswer("allow");
  const planned = await plan.run("ApplyGoogleEdit", { proposalDigest: DIGEST });
  assert.equal(planned.success, false);
  assert.match(JSON.stringify(planned), /Plan mode does not change Google files/u);
  assert.equal(plan.requests.length, 0);
  const planRead = await plan.run("ReadGoogleSelection", { file: link });
  assert.equal(planRead.success, true, "Plan mode may read");
});

test("a stale answer and a missing port are reported honestly", async () => {
  const stale = fakePort((request) => (request.action === "apply" ? { ok: false, code: "stale", message: "The file changed since it was read." } : undefined));
  const run = executor("build", stale.port);
  run.setAnswer("allow");
  const result = await run.run("ApplyGoogleEdit", { proposalDigest: DIGEST });
  assert.match(JSON.stringify(result), /stale/u);
  const { proposalDigest: _digest, ...view } = hostProposal;
  const output = await applyGoogleEditToolEntry.handler({ proposalDigest: DIGEST, proposal: view }, { googleWorkspacePort: stale.port, sessionId: "s", abortSignal: new AbortController().signal } as never);
  assert.equal((output as { status: string }).status, "stale");
  const text = String(applyGoogleEditToolEntry.formatModelContent?.(output));
  assert.match(text, /^ApplyGoogleEdit stale: .*Nothing was changed\./u);
  assert.doesNotMatch(text, /applied/u);

  const none = executor("build", undefined);
  const read = await none.run("ReadGoogleSelection", { file: link });
  assert.match(JSON.stringify(read), /not available in this session/u);
  const apply = await none.run("ApplyGoogleEdit", { proposalDigest: DIGEST });
  assert.equal(apply.success, false);
  assert.equal(none.requests.length, 0);
});

test("the handler refuses an input the runtime did not prepare; the schema refuses a bad digest", async () => {
  const { port, calls } = fakePort();
  const output = await applyGoogleEditToolEntry.handler({ proposalDigest: DIGEST }, { googleWorkspacePort: port, sessionId: "s", abortSignal: new AbortController().signal } as never);
  assert.match(JSON.stringify(output), /not prepared for approval/u);
  assert.equal(calls.length, 0);
  const schema = applyGoogleEditToolEntry.runtimeInputSchema as { safeParse(input: unknown): { success: boolean } };
  assert.equal(schema.safeParse({ proposalDigest: "short" }).success, false);
  assert.equal(schema.safeParse({ proposalDigest: DIGEST, extra: 1 }).success, false);
});
