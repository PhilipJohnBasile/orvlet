// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/gitRepositoryTrustGate.test.ts
// The renderer's trust gate in front of every Git service call (specs/git-hardening.md, "Prompt").
import assert from "node:assert/strict";
import test from "node:test";
import { GIT_REPOSITORY_TRUST_REQUIRED_CODE } from "../packages/shared/src/git-repository-trust.ts";
import { gateGitService, withGitRepositoryTrustGate } from "../packages/ui/src/lib/gitRepositoryTrustGate.ts";
import { useGitRepositoryTrustStore } from "../packages/ui/src/store/gitRepositoryTrustStore.ts";

const digest = "a".repeat(64);
function trustError() {
  return Object.assign(new Error("trust required"), {
    code: GIT_REPOSITORY_TRUST_REQUIRED_CODE,
    data: { workspacePath: "/work", digest, items: [{ kind: "hook", name: "pre-commit", path: "/work/.git/hooks/pre-commit", sha256: digest }] },
  });
}

function fakeGitService() {
  const calls: string[] = [];
  let trusted = false;
  const service = {
    async commit(params: { message: string }) {
      calls.push(`commit:${params.message}`);
      if (!trusted) throw trustError();
      return { commitHash: "abc" };
    },
    async setRepositoryTrust(params: { decision: string; digest: string }) {
      calls.push(`set:${params.decision}:${params.digest === digest}`);
      trusted = true;
      return {};
    },
    onDidChange: (listener: () => void) => ({ dispose: () => listener }),
  };
  return { service, calls };
}

test("a rejected Git action asks once, saves the decision on the same Host and retries", async () => {
  const { service, calls } = fakeGitService();
  const gated = gateGitService(service as never) as unknown as typeof service;
  const pending = gated.commit({ message: "one" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const question = useGitRepositoryTrustStore.getState().pending;
  assert.ok(question, "the prompt is shown");
  assert.equal(question!.data.items.length, 1);
  await question!.save("trusted");
  useGitRepositoryTrustStore.getState().settle("trusted");
  assert.deepEqual(await pending, { commitHash: "abc" });
  assert.deepEqual(calls, ["commit:one", "set:trusted:true", "commit:one"]);
  assert.equal(typeof gated.onDidChange(() => undefined).dispose, "function", "events pass through");
});

test("closing the prompt rejects the action with its original error; gates are stable", async () => {
  const { service, calls } = fakeGitService();
  const gated = gateGitService(service as never) as unknown as typeof service;
  const pending = gated.commit({ message: "two" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  useGitRepositoryTrustStore.getState().settle(null);
  await assert.rejects(pending, (error: { code?: string }) => error.code === GIT_REPOSITORY_TRUST_REQUIRED_CODE);
  assert.deepEqual(calls, ["commit:two"]);
  const accessor = { gitService: service };
  const gate = withGitRepositoryTrustGate(accessor as never);
  assert.equal(withGitRepositoryTrustGate(accessor as never), gate);
  assert.equal(withGitRepositoryTrustGate(gate), gate, "wrapping a gate returns it");
  assert.equal((gate as unknown as typeof accessor).gitService, gateGitService(service as never));
});
