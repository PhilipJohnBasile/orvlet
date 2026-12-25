// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitHubService } from "../src/git/githubService.js";
import { LINEAR_API_KEY_CREDENTIAL_KEY, linearAccountCredentialKey } from "@orvlet/shared/linear-issues";
import { createGitHubIssueDriver } from "../src/issues/drivers/githubIssueDriver.js";
import { createLinearIssueDriver } from "../src/issues/drivers/linearIssueDriver.js";
import { createIssueTrackerRegistry } from "../src/issues/issueTrackerRegistry.js";
import { createMemoryProjectTrackerBindingsStore } from "../src/issues/threadIssuesStore.js";
import { createUnifiedIssueService } from "../src/issues/unifiedIssueService.js";

test("native stack auto-merge pins the head and GHES disable uses an isolated document", async (t) => {
  const workspacePath = await mkdtemp(join(tmpdir(), "orvlet-row3297-"));
  t.after(() => rm(workspacePath, { recursive: true, force: true }));
  const git = (args: string[]) => execFileSync("git", args, { cwd: workspacePath });
  git(["init", "-q"]);
  git(["remote", "add", "origin", "https://github.enterprise.test/owner/repo.git"]);
  const calls: Array<{ query: string; variables: Record<string, unknown> }> = [];
  let supported = true;
  const github = createGitHubService({
    credentialStore: { load: async () => "fixture", save: async () => {}, delete: async () => {} },
    fetch: async (url, init) => {
      assert.equal(String(url), "https://github.enterprise.test/api/graphql");
      const call = JSON.parse(String(init?.body));
      calls.push(call);
      if (call.query.trimStart().startsWith("query")) {
        return Response.json({ data: { repository: { pullRequest: { id: "PR_3" } } } });
      }
      return !supported && call.query.includes("includeStack")
        ? Response.json({ errors: [{ message: "Unknown input field includeStack" }] })
        : Response.json({ data: { [call.query.includes("disablePullRequestAutoMerge")
          ? "disablePullRequestAutoMerge" : "enablePullRequestAutoMerge"]: { pullRequest: { id: "PR_3" } } } });
    },
  });
  const headSha = "a".repeat(40);
  const request = { workspacePath, number: 3, headSha, method: "squash", includeStack: true } as const;
  const enabled = await github.enablePullRequestAutoMerge(request);
  assert.equal(enabled.ok, true, enabled.ok ? undefined : enabled.error.message);
  assert.match(calls.at(-1)!.query, /includeStack:true/u);
  assert.deepEqual(calls.at(-1)!.variables, { id: "PR_3", head: headSha, method: "SQUASH" });
  supported = false;
  const refused = await github.enablePullRequestAutoMerge(request);
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.match(refused.error.message, /does not support native stack auto-merge/u);
  assert.equal(calls.filter((call) => call.query.startsWith("mutation")).length, 2);
  assert.equal((await github.disablePullRequestAutoMerge({ workspacePath, number: 3 })).ok, true);
  assert.match(calls.at(-1)!.query, /disablePullRequestAutoMerge/u);
  assert.doesNotMatch(calls.at(-1)!.query, /includeStack/u);
});

test("GitHub planning statuses are read and written by ID with legacy state fallback", async () => {
  const graphCalls: Array<{ query: string; variables: Record<string, unknown> }> = [];
  let supported = true;
  const driver = createGitHubIssueDriver({
    run: async (_command, args, options) => {
      let payload: unknown = args.includes("graphql") ? undefined : args.some((arg) => arg.includes("/comments")) ? [] : { number: 7, state: "open" };
      if (args.includes("graphql")) {
        const call = JSON.parse(options.input ?? "");
        graphCalls.push(call);
        const status = { id: "PS_123", name: "In Progress", category: { state: "OPEN" } };
        payload = !supported
          ? { errors: [{ message: "Unknown planningStatuses field" }] }
          : call.query.startsWith("mutation")
            ? { data: { setIssueStatus: { clientMutationId: null } } }
            : { data: { repository: { issue: { id: "I_7", status, viewerCanSetStatus: true },
              planningStatuses: { nodes: [status] } } } };
      }
      return { stdout: JSON.stringify(payload), stderr: "", exitCode: 0, timedOut: false, notFound: false };
    },
  });
  const ref = { cwd: "/repo", host: "github.com", scope: "owner/repo", key: "7" };
  assert.equal((await driver.getIssue(ref)).state.planningStatusId, "PS_123");
  await driver.setState!({ ...ref, state: "PS_123" });
  assert.deepEqual(graphCalls.at(-1)?.variables, { issueId: "I_7", statusId: "PS_123" });
  supported = false;
  assert.deepEqual((await driver.getIssue(ref)).states.map((state) => state.name), ["open", "closed", "not planned"]);
});

test("Linear uses workspace identity, explicit team selection, and per-account credential keys", async () => {
  const keys: string[] = [];
  const driver = createLinearIssueDriver({
    credentials: { load: async (key) => {
      keys.push(key);
      return "lin_api_ABCDEFGHIJKLMNOP";
    } },
    fetch: async () => Response.json({ data: { issues: { nodes: [], pageInfo: { hasNextPage: false } } } }),
  });
  const project = { projectId: "one", projectTitle: "One", workspacePath: "/repo", workspaceIdentity: "remote:one" };
  const other = { ...project, projectId: "two", workspaceIdentity: "remote:two" };
  const service = createUnifiedIssueService({
    registry: createIssueTrackerRegistry([driver]),
    bindings: createMemoryProjectTrackerBindingsStore(),
  });
  await service.setProjectBinding({
    ...project,
    binding: { tracker: "linear", scope: "ENG", additionalScopes: ["personal/ENG"] },
  });
  await assert.rejects(service.projectScope("one", project, {}), /Pass scope/u);
  assert.equal((await service.projectScope("one", project, { scope: "personal/ENG" })).scope, "PERSONAL/ENG");
  await assert.rejects(service.projectScope("two", other, {}), /no supported issue tracker/u);
  await service.list({ projects: [project], state: "all" });
  assert.deepEqual(keys.sort(), [LINEAR_API_KEY_CREDENTIAL_KEY, linearAccountCredentialKey("personal")]);
});
