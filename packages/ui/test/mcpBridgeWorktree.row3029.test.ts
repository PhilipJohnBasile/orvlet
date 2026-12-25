// Row 3029: the window's `worktrees.create` handler creates one managed worktree through the real
// Git service boundary and refuses a remote or unknown workspace before Git runs.
// Run with: pnpm exec tsx --test packages/ui/test/mcpBridgeWorktree.row3029.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { createWorktreeForBridge } from "../src/mcp-bridge/mcpBridgeWorktree.js";

const projects = [
  { workspacePath: "/work/app", label: "app", isNoProject: false },
  { workspacePath: "/work/api", workspaceIdentity: "remote:ssh:box:/work/api", label: "api", isNoProject: false },
];

function fixture() {
  const calls: unknown[] = [];
  let claimed = 0;
  const outcomes: unknown[] = [];
  const services = {
    gitService: {
      createWorktree: async (request: unknown) => {
        calls.push(request);
        return { worktreePath: "/work/app-wt", branch: "orvlet/fix-it" };
      },
    },
  };
  return {
    calls,
    outcomes,
    get claimed() {
      return claimed;
    },
    services,
    claim: () => {
      claimed += 1;
    },
    done: (outcome: unknown) => outcomes.push(outcome),
  };
}

test("creates one worktree through the app's Git service and answers its path and branch", async () => {
  const f = fixture();
  createWorktreeForBridge({
    request: { requestId: "1", method: "worktrees.create", params: { workspace: "/work/app", title: "fix-it" } },
    projects: projects as never,
    services: f.services as never,
    claim: f.claim,
    done: f.done,
  });
  assert.equal(f.claimed, 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.calls, [{ workspacePath: "/work/app", title: "fix-it", createdBy: "user" }]);
  assert.deepEqual(f.outcomes, [{ ok: true, result: { path: "/work/app-wt", branch: "orvlet/fix-it" } }]);
});

test("a remote or unknown workspace is refused before Git runs", () => {
  for (const workspace of ["/work/api", "/work/missing"]) {
    const f = fixture();
    createWorktreeForBridge({
      request: { requestId: "1", method: "worktrees.create", params: { workspace } },
      projects: projects as never,
      services: f.services as never,
      claim: f.claim,
      done: f.done,
    });
    assert.equal(f.claimed, 0);
    assert.deepEqual(f.calls, []);
    assert.equal((f.outcomes[0] as { ok: boolean; error: { code: string } }).ok, false);
    assert.equal((f.outcomes[0] as { error: { code: string } }).error.code, "not_found");
  }
});

test("invalid parameters are refused without claiming the request", () => {
  const f = fixture();
  createWorktreeForBridge({
    request: { requestId: "1", method: "worktrees.create", params: { workspace: "" } },
    projects: projects as never,
    services: f.services as never,
    claim: f.claim,
    done: f.done,
  });
  assert.equal(f.claimed, 0);
  assert.equal((f.outcomes[0] as { error: { code: string } }).error.code, "invalid_params");
});
