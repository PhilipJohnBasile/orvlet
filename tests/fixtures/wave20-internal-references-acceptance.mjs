// Read-only row 207 gate through the real Orvlet protocol agent and its tool executor.
// Run with: pnpm exec tsx tests/fixtures/wave20-internal-references-acceptance.mjs
// The scripted model is loopback-only; GitHub references are fetched by the Host reader below
// using the caller's existing gh configuration. All repository/profile/skill files are disposable.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createGitIssueService } from "../../packages/services/src/git/gitIssueService.ts";
import { createGitHubService } from "../../packages/services/src/git/githubService.ts";
import { createGitHubReferenceReader } from "../../packages/services/src/orvlet-agent/githubReferenceRead.ts";
import {
  orvletGitHubReferenceRequestParamsSchema,
  orvletGitHubReferenceResponseSchema,
  orvletProtocolMethods,
} from "../../packages/shared/src/orvlet-protocol/index.ts";
import { startProtocolAgent } from "../../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";

const execFileAsync = promisify(execFile);
const repositoryUrl = "https://github.com/PhilipJohnBasile/callsieve.git";
const cases = [
  { tool: "Read", args: { file_path: "pr://12" }, expected: "tiktoken-rs", prompt: "Read pr://12" },
  {
    tool: "Grep",
    args: { pattern: "tiktoken-rs", path: "pr://12", output_mode: "content" },
    expected: "tiktoken-rs",
    prompt: "Grep pr://12 for tiktoken-rs",
  },
  {
    tool: "Read",
    args: { file_path: "issue://4" },
    expected: "GitHub issue 4",
    prompt: "Read issue://4",
  },
  {
    tool: "Grep",
    args: { pattern: "GitHub issue 4", path: "issue://4", output_mode: "content", "-i": true },
    expected: "GitHub issue 4",
    prompt: "Grep issue://4 for its heading",
  },
  {
    tool: "Read",
    args: { file_path: "skill://wave20-proof" },
    expected: "LOCAL_REFERENCE_MARKER",
    prompt: "Read skill://wave20-proof",
  },
  {
    tool: "Grep",
    args: {
      pattern: "LOCAL_REFERENCE_MARKER",
      path: "skill://wave20-proof",
      output_mode: "content",
    },
    expected: "LOCAL_REFERENCE_MARKER",
    prompt: "Grep the wave20-proof skill for its marker",
  },
  {
    tool: "Read",
    args: { file_path: "agent://Cats" },
    expected: "CATS_PROFILE_MARKER",
    prompt: "Read agent://Cats",
  },
  {
    tool: "Grep",
    args: { pattern: "CATS_PROFILE_MARKER", path: "agent://Cats", output_mode: "content" },
    expected: "CATS_PROFILE_MARKER",
    prompt: "Grep agent://Cats for its marker",
  },
];

function toolNames(body) {
  return (body.tools ?? []).map((tool) => tool.function?.name).filter(Boolean);
}

function latestToolResult(body) {
  const messages = body.messages ?? [];
  return [...messages].reverse().find((message) => message.role === "tool");
}

function safeToolDiagnostic(content) {
  return String(content ?? "")
    .replace(/Bearer\s+\S+/giu, "Bearer [redacted]")
    .replace(/(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,})/giu, "[redacted]")
    .replace(/(?:GH_TOKEN|GITHUB_TOKEN)=\S+/giu, "[redacted environment value]")
    .slice(0, 120);
}

function awaitHostReferenceResponder(host) {
  // FakeHost is a sync-only fixture helper. The real Host read uses gh asynchronously, so teach this
  // disposable bridge to await only that existing protocol request and leave every other path intact.
  const receive = host.receive.bind(host);
  host.receive = (message) => {
    if (
      message.method !== orvletProtocolMethods.interactionReadGitHubReference ||
      message.id === undefined
    ) {
      receive(message);
      return;
    }
    host.serverRequests.push(message);
    if (host.heldServerRequestMethods.has(message.method)) return;
    const responder = host.serverResponders.get(message.method);
    Promise.resolve(responder?.(message.params) ?? {})
      .then((result) => host.input.write(`${JSON.stringify({ id: message.id, result })}\n`))
      .catch(() =>
        host.input.write(
          `${JSON.stringify({
            id: message.id,
            error: { code: -32000, message: "Read-only GitHub reference lookup failed." },
          })}\n`,
        ),
      );
  };
}

async function makeHarness() {
  // Capture the actual Host environment before the isolated app harness changes HOME for Orvlet.
  const hostEnv = { ...process.env };
  let nextCase = 0;
  let pendingExpected;
  const outcomes = [];
  const githubReads = [];
  const githubStageReads = [];
  const fixtureStartedAt = Date.now();
  let githubRpcCalls = 0;
  const harness = await startProtocolAgent(
    (body) => {
      if (pendingExpected) {
        const result = latestToolResult(body);
        const recentToolResults = (body.messages ?? [])
          .filter((message) => message.role === "tool")
          .slice(-4)
          .map((message) => ({
            name: message.name ?? null,
            toolCallId: message.tool_call_id ?? null,
            contentType: typeof message.content,
            contentLength: JSON.stringify(message.content ?? "").length,
            expectedContentObserved: JSON.stringify(message.content ?? "").includes(
              pendingExpected.expected,
            ),
          }));
        const offered = toolNames(body);
        outcomes.push({
          prompt: pendingExpected.prompt,
          readOffered: offered.includes("Read"),
          grepOffered: offered.includes("Grep"),
          toolResultReturned: Boolean(result),
          expectedContentObserved: Boolean(
            result && JSON.stringify(result.content).includes(pendingExpected.expected),
          ),
          ...(result && !JSON.stringify(result.content).includes(pendingExpected.expected)
            ? { safeToolDiagnostic: safeToolDiagnostic(result.content) }
            : {}),
          recentToolResults,
        });
        const answer = `Reference gate ${pendingExpected.index} completed.`;
        pendingExpected = undefined;
        return { text: answer };
      }

      const current = cases[nextCase++];
      if (!current) {
        outcomes.push({ prompt: "unexpected extra model request", toolResultReturned: false });
        return { text: "Unexpected extra model request." };
      }
      pendingExpected = { ...current, index: nextCase };
      return { toolCall: { name: current.tool, arguments: current.args } };
    },
    { modelProperties: { promptProfile: "full" } },
  );
  awaitHostReferenceResponder(harness.host);

  const issueService = createGitIssueService({ env: () => hostEnv });
  const githubService = createGitHubService({ env: () => hostEnv });
  const timeHostStage = async (stage, run) => {
    const startedAtMs = Date.now() - fixtureStartedAt;
    try {
      const result = await run();
      githubStageReads.push({
        stage,
        startedAtMs,
        elapsedMs: Date.now() - fixtureStartedAt - startedAtMs,
        succeeded: true,
      });
      return result;
    } catch (error) {
      githubStageReads.push({
        stage,
        startedAtMs,
        elapsedMs: Date.now() - fixtureStartedAt - startedAtMs,
        succeeded: false,
        errorType: error instanceof Error ? error.name : typeof error,
      });
      throw error;
    }
  };
  const readReference = createGitHubReferenceReader({
    git: {
      getIssueRepository: (input) =>
        timeHostStage("git.getIssueRepository", () => issueService.getIssueRepository(input)),
      previewIssue: (input) =>
        timeHostStage("git.previewIssue", () => issueService.previewIssue(input)),
    },
    github: {
      viewPullRequestForCheckout: (input) =>
        timeHostStage("github.viewPullRequestForCheckout", () =>
          githubService.viewPullRequestForCheckout(input),
        ),
    },
  });
  harness.host.serverResponders.set(
    orvletProtocolMethods.interactionReadGitHubReference,
    async (rawParams) => {
      githubRpcCalls += 1;
      const startedAtMs = Date.now() - fixtureStartedAt;
      let target = { scheme: "unknown", number: 0 };
      try {
        const params = orvletGitHubReferenceRequestParamsSchema.parse(rawParams);
        target = { scheme: params.reference.scheme, number: params.reference.number };
        const document = await readReference({
          workspace: params.workspace,
          reference: params.reference,
        });
        githubReads.push({
          scheme: document.scheme,
          number: document.number,
          startedAtMs,
          completedAtMs: Date.now() - fixtureStartedAt,
          elapsedMs: Date.now() - fixtureStartedAt - startedAtMs,
          succeeded: true,
        });
        return orvletGitHubReferenceResponseSchema.parse({ ok: true, document });
      } catch (error) {
        githubReads.push({
          ...target,
          startedAtMs,
          completedAtMs: Date.now() - fixtureStartedAt,
          elapsedMs: Date.now() - fixtureStartedAt - startedAtMs,
          succeeded: false,
          errorType: error instanceof Error ? error.name : typeof error,
        });
        // Do not expose CLI diagnostics, environment details, or credential-adjacent data on failure.
        return orvletGitHubReferenceResponseSchema.parse({
          ok: false,
          errorMessage: "Read-only GitHub reference lookup failed.",
        });
      }
    },
  );
  harness.gate = {
    get nextCase() {
      return nextCase;
    },
    get pendingExpected() {
      return pendingExpected?.prompt;
    },
    outcomes,
    githubReads,
    githubStageReads,
    get githubRpcCalls() {
      return githubRpcCalls;
    },
  };
  return harness;
}

async function prepareWorkspace(harness) {
  const workspace = harness.home.workspace;
  await execFileAsync("git", ["init", "-q"], { cwd: workspace });
  await execFileAsync("git", ["remote", "add", "origin", repositoryUrl], { cwd: workspace });
  const skill = `${workspace}/.orvlet/skills/wave20-proof`;
  const agents = `${workspace}/.orvlet/agents`;
  await mkdir(skill, { recursive: true });
  await mkdir(agents, { recursive: true });
  await writeFile(
    `${skill}/SKILL.md`,
    "---\nname: wave20-proof\ndescription: Disposable reference gate.\n---\n\nLOCAL_REFERENCE_MARKER\n",
  );
  await writeFile(
    `${agents}/Cats.md`,
    "---\nname: Cats\ndescription: Disposable local agent profile.\ntools: Read, Grep\n---\n\nCATS_PROFILE_MARKER\n",
  );
}

async function main() {
  let harness;
  try {
    harness = await makeHarness();
    await prepareWorkspace(harness);
    const created = await harness.host.command("createSession", null, {
      workspaceId: harness.home.workspace,
      config: { mode: "build" },
      agentProfile: "custom:Cats",
    });
    assert.equal(created.status, "accepted", "the disposable protocol session starts");
    const sessionId = created.result.sessionId;
    await harness.host.subscribe(sessionId);

    for (const [index, current] of cases.entries()) {
      const accepted = await harness.host.command("sendText", sessionId, { text: current.prompt });
      assert.equal(
        accepted.status,
        "accepted",
        `the protocol accepts ${current.tool} ${current.prompt}`,
      );
      await harness.host.waitForAnswer(sessionId, `Reference gate ${index + 1} completed.`, 60_000);
    }
    assert.equal(
      harness.gate.nextCase,
      cases.length,
      "all eight real Read/Grep tool calls were dispatched",
    );
    assert.equal(
      harness.gate.pendingExpected,
      undefined,
      "all tool results reached the next model request",
    );
    const failed = harness.gate.outcomes.filter(
      (outcome) =>
        !outcome.readOffered ||
        !outcome.grepOffered ||
        !outcome.toolResultReturned ||
        !outcome.expectedContentObserved,
    );
    if (failed.length > 0) {
      process.stderr.write(
        `${JSON.stringify({
          failed,
          githubReads: harness.gate.githubReads,
          githubStageReads: harness.gate.githubStageReads,
          githubRpcCalls: harness.gate.githubRpcCalls,
          githubReferenceMethod: orvletProtocolMethods.interactionReadGitHubReference,
          hostMethods: [...new Set(harness.host.serverRequests.map((request) => request.method))],
          toolArguments: cases.slice(0, 4).map(({ tool, args }) => ({ tool, args })),
        })}\n`,
      );
    }
    assert.deepEqual(
      failed,
      [],
      "tool dispatch did not return all requested reference content to the model",
    );
    process.stdout.write(
      JSON.stringify({
        result: "PASS",
        path: "real Orvlet Protocol agent -> runtime Read/Grep tools -> Host GitHub reference RPC",
        references: ["pr://12", "issue://4", "skill://wave20-proof", "agent://Cats"],
        calls: cases.map(({ tool, prompt }) => `${tool}: ${prompt}`),
        verifiedResults: harness.gate.outcomes.length,
        githubReads: harness.gate.githubReads,
        githubStageReads: harness.gate.githubStageReads,
        model: "scripted loopback fixture; no external model request",
        github: "read-only public callsieve repo via existing gh auth; no credentials emitted",
        workspace: "disposable isolated home; removed during cleanup",
        hostBoundary:
          "FakeHost transports protocol frames and delegates GitHub reads to the production Host reader/services",
      }) + "\n",
    );
  } finally {
    await harness?.close();
  }
}

await main();
