import assert from "node:assert/strict";
import test from "node:test";
import { GitHubReferenceUnavailableError } from "@orvlet/contracts";
import type { GitHubReferenceDocument, GitHubReferencePort } from "@orvlet/contracts";
import { orvletProtocolMethods, type OrvletWorkspaceRef } from "@orvlet/shared";
import { createProtocolGitHubReferencePort } from "../src/orvlet-protocol/github-reference-port.js";
import { ProtocolRequestError, type OrvletProtocolAgentServerContext } from "../src/orvlet-protocol/server-types.js";

const workspace: OrvletWorkspaceRef = {
  workspacePath: "/work/project",
  workspaceIdentity: "github.com:owner/project",
  remoteSessionId: "remote-session-7",
  workspaceKey: "workspace-key-7",
};

const document: GitHubReferenceDocument = {
  scheme: "pr",
  repository: { host: "github.com", path: "owner/project" },
  number: 17,
  title: "PR title",
  state: "OPEN",
  url: "https://github.com/owner/project/pull/17",
  body: "PR body",
  author: "contributor",
};

test("GitHub reference port forwards the workspace binding and parses the bounded response", async () => {
  const calls: unknown[][] = [];
  const context = {
    requestClient: async (...args: unknown[]) => {
      calls.push(args);
      const schema = args[2] as { parse(value: unknown): unknown };
      return schema.parse({ ok: true, document });
    },
  } as unknown as OrvletProtocolAgentServerContext;
  const port: GitHubReferencePort = createProtocolGitHubReferencePort(context, workspace);
  const abortSignal = new AbortController().signal;

  assert.deepEqual(await port.readReference({
    sessionId: "session-9",
    reference: { kind: "github", scheme: "pr", number: 17 },
    abortSignal,
  }), document);

  const [method, params, _schema, options] = calls[0] as [
    string,
    { requestId: string; sessionId: string; workspace: OrvletWorkspaceRef; reference: unknown },
    unknown,
    { signal?: AbortSignal; timeoutMs?: number },
  ];
  assert.equal(method, orvletProtocolMethods.interactionReadGitHubReference);
  assert.equal(params.sessionId, "session-9");
  assert.deepEqual(params.workspace, workspace);
  assert.deepEqual(params.reference, { kind: "github", scheme: "pr", number: 17 });
  assert.match(params.requestId, /^session-9:github-reference:/u);
  assert.equal(options.signal, abortSignal);
  assert.equal(options.timeoutMs, 45_000);
});

test("older Hosts without the GitHub reference method report a clear unavailable capability", async () => {
  const context = {
    requestClient: async () => {
      throw new ProtocolRequestError(-32601, "Method not found");
    },
  } as unknown as OrvletProtocolAgentServerContext;
  const port = createProtocolGitHubReferencePort(context, workspace);

  await assert.rejects(
    port.readReference({ sessionId: "session-9", reference: { kind: "github", scheme: "issue", number: 42 } }),
    (error: unknown) => error instanceof GitHubReferenceUnavailableError &&
      error.message === "GitHub references are not available on this Orvlet host.",
  );
});
