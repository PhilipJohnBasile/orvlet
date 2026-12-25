// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Opt-in real local model runs (nothing is downloaded) for ledger rows 1672, 1655 and 1666:
//   ORVLET_ENGINE_TEST_MODEL_HOME=<home with the cached model> [ORVLET_ENGINE_EXECUTABLE=<orvlet-engine>]
//   [ORVLET_REVIEW_REAL_MODEL=mlx-community/Qwen3-4B-Instruct-2507-4bit] [ORVLET_REVIEW_REAL_RECEIPT=<receipt.json>]
//   pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/review-real-model.row1672-1655-1666.test.ts
// The real protocol agent reviews and simplifies changes in disposable repositories with a model the
// Orvlet Engine serves on 127.0.0.1, and the built CLI runs `orvlet security scan --review` from the
// pre-commit hook while outbound network is denied by a sandbox profile that allows only loopback.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { applyChangeSimplifyEdit } from "@orvlet/shared/change-review";
import { startOrvletEngineProcess } from "../../../../../packages/desktop/src/main/orvletEngineProcess.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";
import { startRecordingRelay, type RecordingRelay } from "./memory-rag-relay.ts";
import { useModelId } from "./memory-rag-scenario.ts";
import { DEFAULT_ENGINE, REPO_ROOT } from "./real-model-tool-harness.ts";
import { startProtocolHost } from "./review-protocol-harness.ts";

const env = process.env;
const engineHome = env.ORVLET_ENGINE_TEST_MODEL_HOME;
const requested = env.ORVLET_REVIEW_REAL_MODEL ?? "mlx-community/Qwen3-4B-Instruct-2507-4bit";
const CLI_BUNDLE = join(REPO_ROOT, "apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
const skip = !engineHome ? "set ORVLET_ENGINE_TEST_MODEL_HOME to run against a cached local model" : false;
const GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" };

const receipt: Record<string, unknown> = { model: requested, startedAt: new Date().toISOString(), runs: {} };
const teardown: Array<() => Promise<unknown>> = [];
let home: AcpHome;
let relay: RecordingRelay;

before(async () => {
  if (skip) return;
  const state = await mkdtemp(join(tmpdir(), "orvlet-review-real-"));
  teardown.push(() => rm(state, { recursive: true, force: true }));
  const token = randomBytes(32).toString("hex");
  const engine = await startOrvletEngineProcess({
    executablePath: env.ORVLET_ENGINE_EXECUTABLE ?? DEFAULT_ENGINE,
    token,
    engineOptions: { home: engineHome!, stateDirectory: state, promptReuse: true, idleUnloadSeconds: 0 } as never,
    logger: { info() {}, warn() {} } as never,
    startTimeoutMs: 60_000,
  });
  teardown.push(() => engine.stop());
  const models = (await engine.request("listModels")) as Array<{ id: string }>;
  const found = models.find((candidate) => candidate.id.includes(requested));
  assert.ok(found, `a cached model matching ${requested} is required; nothing is downloaded`);
  await engine.request("load", { model: found.id, contextTokens: 32_768 });
  relay = await startRecordingRelay(new URL(`http://127.0.0.1:${engine.port}/v1`), token);
  teardown.push(() => relay.close());
  home = await createAcpHome(relay.port, undefined, { modelProperties: { contextWindow: 32_768 } });
  teardown.push(() => home.cleanup());
  await useModelId(home, found.id);
  receipt.modelId = found.id;
});

after(async () => {
  for (const step of teardown.reverse()) await step().catch(() => undefined);
  receipt.finishedAt = new Date().toISOString();
  if (env.ORVLET_REVIEW_REAL_RECEIPT) await writeFile(env.ORVLET_REVIEW_REAL_RECEIPT, `${JSON.stringify(receipt, null, 2)}\n`);
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: { ...home.env, ...GIT_ENV }, encoding: "utf8" });
}

async function repo(name: string, files: Record<string, string>): Promise<string> {
  const root = join(home.home, name);
  await mkdir(root, { recursive: true });
  git(root, "init", "-q", "-b", "main");
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), content);
  }
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "initial");
  return root;
}

async function trust(decisions: Record<string, "trusted" | "untrusted">): Promise<void> {
  const folders = Object.fromEntries(Object.entries(decisions).map(([key, decision]) => [key, { decision, decidedAt: 1, source: "cli" }]));
  await writeFile(join(home.home, ".orvlet", "cli", "folder-trust.json"), JSON.stringify({ version: 1, migrated: true, folders }));
}

function patchOf(root: string, path: string): string {
  const diff = git(root, "diff", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "--", path);
  return diff.slice(diff.indexOf("@@"));
}

test("row 1672: a real local review flags the forbidden pattern citing the AGENTS.md rule; untrusted contributes none", { skip, timeout: 900_000 }, async () => {
  const root = await repo("rules-repo", {
    "AGENTS.md": "# Project\n\n## Review rules\n\n- Never call `console.log` in `src/`; use the `log()` helper from `src/log.ts`. Flag every `console.log` in `src/` as P1 and cite this rule.\n",
    "src/log.ts": "export function log(message: string): void {\n  process.stderr.write(`${message}\\n`);\n}\n",
    "src/total.ts": "export function total(values: number[]): number {\n  return values.reduce((sum, value) => sum + value, 0);\n}\n",
  });
  await writeFile(join(root, "src/total.ts"), "export function total(values: number[]): number {\n  const sum = values.reduce((acc, value) => acc + value, 0);\n  console.log(`total is ${sum}`);\n  return sum;\n}\n");
  const files = [{ path: "src/total.ts", patch: patchOf(root, "src/total.ts") }];
  const host = startProtocolHost({ cwd: home.workspace, env: home.env });
  try {
    await trust({ [root]: "trusted" });
    const started = Date.now();
    const trusted = await host.call("workspace/reviewChanges", { workspace: { workspacePath: root, workspaceKey: root }, operationId: `r-${randomUUID()}`, sourceLabel: "unstaged changes", files }, 600_000);
    assert.equal(trusted.error, undefined, JSON.stringify(trusted.error));
    const result = trusted.result as { findings: Array<{ path: string; startLine: number; endLine: number; title: string; priority?: string; ruleIds?: string[] }>; reviewRules: { status: string; rules: Array<{ id: string; text: string }> }; usage: unknown; requestCount: number };
    const flagged = result.findings.filter((finding) => finding.path === "src/total.ts" && finding.startLine <= 3 && finding.endLine >= 3);
    (receipt.runs as Record<string, unknown>).row1672Trusted = { seconds: Math.round((Date.now() - started) / 1000), reviewRules: result.reviewRules, findings: result.findings, requestCount: result.requestCount, usage: result.usage };
    assert.equal(result.reviewRules.status, "applied");
    assert.equal(result.reviewRules.rules[0]!.id, "R1");
    assert.ok(flagged.length > 0, `the console.log line is flagged: ${JSON.stringify(result.findings)}`);
    assert.ok(flagged.some((finding) => finding.ruleIds?.includes("R1")), `a finding cites R1: ${JSON.stringify(flagged)}`);

    await trust({ [root]: "untrusted" });
    const before = relay.exchanges.length;
    const untrusted = await host.call("workspace/reviewChanges", { workspace: { workspacePath: root, workspaceKey: root }, operationId: `r-${randomUUID()}`, sourceLabel: "unstaged changes", files }, 600_000);
    assert.equal(untrusted.error, undefined, JSON.stringify(untrusted.error));
    const plain = untrusted.result as { findings: Array<{ ruleIds?: string[] }>; reviewRules: { status: string; rules: unknown[] } };
    const prompts = relay.exchanges.slice(before).map((exchange) => exchange.request);
    (receipt.runs as Record<string, unknown>).row1672Untrusted = { reviewRules: plain.reviewRules, findings: plain.findings, promptMentionsRule: prompts.some((text) => text.includes("Repository review rules")) };
    assert.equal(plain.reviewRules.status, "untrusted");
    assert.ok(!prompts.some((text) => text.includes("Repository review rules")), "no rule reached the model");
    assert.ok(plain.findings.every((finding) => !finding.ruleIds), "no finding cites a rule");
  } finally {
    await host.close();
  }
});

test("row 1655: a real local model proposes removing an introduced duplicate helper; accepting it changes only that file", { skip, timeout: 900_000 }, async () => {
  const root = await repo("simplify-repo", {
    "src/names.ts": "export function fullName(first: string, last: string): string {\n  return `${first} ${last}`.trim();\n}\n",
    "src/other.ts": "export const unrelated = 1;\n",
  });
  await writeFile(
    join(root, "src/names.ts"),
    "export function fullName(first: string, last: string): string {\n  return `${first} ${last}`.trim();\n}\n\nexport function displayName(first: string, last: string): string {\n  return `${first} ${last}`.trim();\n}\n\nexport function greeting(first: string, last: string): string {\n  return `Hello, ${displayName(first, last)}!`;\n}\n",
  );
  const files = [{ path: "src/names.ts", patch: patchOf(root, "src/names.ts") }];
  const host = startProtocolHost({ cwd: home.workspace, env: home.env });
  try {
    const started = Date.now();
    const response = await host.call("workspace/reviewChanges", { workspace: { workspacePath: root, workspaceKey: root }, operationId: `s-${randomUUID()}`, sourceLabel: "unstaged changes", files, mode: "simplify" }, 600_000);
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    const result = response.result as { simplifyEdits: Array<{ id: string; path: string; kind: string; title: string; search: string; replace: string; patch: string }>; droppedCount: number; requestCount: number; usage: unknown };
    (receipt.runs as Record<string, unknown>).row1655 = { seconds: Math.round((Date.now() - started) / 1000), edits: result.simplifyEdits, droppedCount: result.droppedCount, requestCount: result.requestCount, usage: result.usage };
    const duplicate = result.simplifyEdits.find((edit) => edit.path === "src/names.ts" && edit.search.includes("displayName"));
    assert.ok(duplicate, `an edit addresses the duplicate displayName helper: ${JSON.stringify(result.simplifyEdits)}`);
    assert.equal(await readFile(join(root, "src/other.ts"), "utf8"), "export const unrelated = 1;\n");
    // Accept exactly that edit as the Review pane does: applied to the current file text.
    const current = await readFile(join(root, "src/names.ts"), "utf8");
    const applied = applyChangeSimplifyEdit(current, duplicate);
    assert.ok(applied.ok, JSON.stringify(applied));
    await writeFile(join(root, "src/names.ts"), applied.text);
    const status = git(root, "status", "--porcelain").split("\n").filter(Boolean);
    (receipt.runs as Record<string, unknown>).row1655Applied = { status, after: applied.text };
    assert.deepEqual(status, [" M src/names.ts"], "only the edited file changed");
  } finally {
    await host.close();
  }
});

test("row 1666: the installed hook runs the rule scan and a real local model review with outbound network denied", { skip: skip || (!existsSync("/usr/bin/sandbox-exec") ? "sandbox-exec is not available" : false) || (!existsSync(CLI_BUNDLE) ? "build the CLI bundle first" : false), timeout: 900_000 }, async () => {
  const root = await repo("hook-repo", { "src/app.ts": "export const ok = 1;\n" });
  const cliEnv = { ...home.env, ...GIT_ENV, PATH: `${join(process.execPath, "..")}:/usr/bin:/bin` };
  const install = spawnSync(process.execPath, [CLI_BUNDLE, "security", "hook", "install", "--yes", "--with-review", "--max-seconds", "600"], { cwd: root, env: cliEnv, encoding: "utf8" });
  assert.equal(install.status, 0, install.stderr);
  // Outbound network is denied except loopback, where the engine relay listens.
  const profile = '(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))(allow network-outbound (remote unix-socket))';
  const probe = spawnSync("/usr/bin/sandbox-exec", ["-p", profile, "/usr/bin/curl", "-sS", "-m", "5", "-o", "/dev/null", "https://example.com"], { encoding: "utf8" });
  assert.notEqual(probe.status, 0, "the sandbox profile blocks outbound network");
  await writeFile(join(root, "src/keys.ts"), `export const awsKey = "AKIA${"Q".repeat(4)}7EXAMPLE2ZZQ";\nexport function check(token: string, expected: string): boolean {\n  return token == expected;\n}\n`);
  git(root, "add", "src/keys.ts");
  const started = Date.now();
  // Asynchronous: the loopback relay to the engine runs in this process and must keep answering.
  const blocked = await new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
    const child = spawn("/usr/bin/sandbox-exec", ["-p", profile, "git", "commit", "-m", "add keys"], { cwd: root, env: cliEnv });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("close", (status) => done({ status, stdout, stderr }));
  });
  const output = `${blocked.stdout}${blocked.stderr}`;
  (receipt.runs as Record<string, unknown>).row1666 = { seconds: Math.round((Date.now() - started) / 1000), commitExit: blocked.status, networkProbeExit: probe.status, output: output.replace(/AKIA\w+/gu, "[redacted]").slice(0, 6_000) };
  assert.notEqual(blocked.status, 0, output);
  assert.match(output, /secret\.aws-access-key/u);
  assert.match(output, /Model security review \([^)]+\): \d+ finding\(s\)/u, "the model review finished with the network denied");
  assert.equal(git(root, "log", "--oneline").trim().split("\n").length, 1, "nothing was committed");
});
