// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Run with: pnpm exec tsx --test sdk/node/test/prewarm-row1871.test.ts (from the repository root).
// Prewarmed agent process (specs/sdk-embedding.md, "Prewarmed agent process"; ledger row 1871) against
// real child processes speaking ACP on stdio (a fixture agent with a slow `initialize`): the spare is
// initialized before any folder is known, a claim binds folder, profiles and the approval handler,
// the first session starts much faster than a cold start, a spare cannot be claimed twice, and an
// unclaimed spare ends when the host program exits (and never keeps it alive).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { OrvletAcpClient, closeUnclaimedSpares, prewarmAgent, unclaimedSpareCount, type PermissionRequest } from "../src/index.ts";

const AGENT = fileURLToPath(new URL("./fixtures/fake-acp-agent-row1871.mjs", import.meta.url));
const HOST = fileURLToPath(new URL("./fixtures/spare-host-row1871.ts", import.meta.url));
const INIT_MS = 700;
const base = { command: [process.execPath, AGENT], env: { ...process.env, ORVLET_FAKE_INIT_MS: String(INIT_MS) } };

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitDead(pid: number, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!alive(pid)) return true;
    await new Promise((done) => setTimeout(done, 50));
  }
  return !alive(pid);
}

test("a claimed spare opens its first session much faster than a cold start", { timeout: 60_000 }, async () => {
  const spare = await prewarmAgent(base);
  assert.equal(spare.available, true);
  assert.equal(unclaimedSpareCount(), 1);
  // The spare is ready (initialized) before any folder or session is known: time passes meanwhile.
  const claimedAt = Date.now();
  const claimed = await spare.claim({ cwd: "/work/project-a", agentProfile: "reviewer", permissionProfile: "read-only" });
  const claimMs = Date.now() - claimedAt;
  assert.equal(unclaimedSpareCount(), 0);
  assert.equal(spare.available, false);

  const coldAt = Date.now();
  const cold = await OrvletAcpClient.start(base);
  const coldSession = await cold.newSession({ cwd: "/work/project-a" });
  const coldMs = Date.now() - coldAt;
  assert.ok(coldMs >= INIT_MS, `cold start waits for the slow initialize (${coldMs} ms)`);
  assert.ok(claimMs < INIT_MS / 2, `claiming a spare skips it (${claimMs} ms vs ${coldMs} ms)`);

  // The session is bound to the folder and the per-session options given at claim time.
  const result = await claimed.client.prompt(claimed.sessionId, "where are you?");
  assert.match(result.text, /cwd=\/work\/project-a/u);
  assert.match(result.text, /"agentProfile":"reviewer"/u);
  assert.match(result.text, /"permissionProfile":"read-only"/u);
  assert.equal(claimed.modeId, "build");
  assert.ok(coldSession.sessionId);
  await Promise.all([claimed.client.close(), cold.close()]);
});

test("the approval handler is bound at claim time; without one every request is denied", { timeout: 60_000 }, async () => {
  const seen: PermissionRequest[] = [];
  const first = await prewarmAgent({ ...base, env: { ...process.env, ORVLET_FAKE_INIT_MS: "0" } });
  const withHandler = await first.claim({
    cwd: "/work/a",
    approvalHandler: (request) => {
      seen.push(request);
      return request.options.find((option) => option.kind === "allow_once")?.optionId ?? null;
    },
  });
  const allowed = await withHandler.client.prompt(withHandler.sessionId, "ask for a permission");
  assert.match(allowed.text, /permission allowed/u);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.toolName ?? seen[0]?.title, seen[0]?.toolName ?? "Write file");

  const second = await prewarmAgent({ ...base, env: { ...process.env, ORVLET_FAKE_INIT_MS: "0" } });
  const denyDefault = await second.claim({ cwd: "/work/b" });
  const denied = await denyDefault.client.prompt(denyDefault.sessionId, "ask for a permission");
  assert.match(denied.text, /permission denied/u);
  await Promise.all([withHandler.client.close(), denyDefault.client.close()]);
});

test("a spare is claimed once; closing ends an unclaimed spare", { timeout: 60_000 }, async () => {
  const spare = await prewarmAgent({ ...base, env: { ...process.env, ORVLET_FAKE_INIT_MS: "0" } });
  const pid = spare.pid!;
  const claimed = await spare.claim({ cwd: "/work/once" });
  await assert.rejects(spare.claim({ cwd: "/work/twice" }), /already claimed/u);
  await claimed.client.close();

  const idle = await prewarmAgent({ ...base, env: { ...process.env, ORVLET_FAKE_INIT_MS: "0" } });
  const idlePid = idle.pid!;
  assert.equal(alive(idlePid), true);
  await idle.close();
  assert.equal(await waitDead(idlePid), true);
  await assert.rejects(idle.claim({ cwd: "/work/late" }), /has ended/u);
  assert.equal(unclaimedSpareCount(), 0);
  assert.equal(typeof pid, "number");
});

test("closeUnclaimedSpares ends every waiting spare", { timeout: 60_000 }, async () => {
  const env = { ...process.env, ORVLET_FAKE_INIT_MS: "0" };
  const [one, two] = await Promise.all([prewarmAgent({ ...base, env }), prewarmAgent({ ...base, env })]);
  assert.equal(unclaimedSpareCount(), 2);
  await closeUnclaimedSpares();
  assert.equal(unclaimedSpareCount(), 0);
  assert.equal(await waitDead(one.pid!), true);
  assert.equal(await waitDead(two.pid!), true);
});

test("an unclaimed spare ends when the host program exits, and does not keep it alive", { timeout: 60_000 }, async () => {
  const child = spawn(process.execPath, ["--import", "tsx", HOST], { stdio: ["ignore", "pipe", "inherit"], cwd: fileURLToPath(new URL("../../..", import.meta.url)) });
  let out = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => (out += chunk));
  const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
  assert.equal(code, 0, "the host exited by itself although a spare was still waiting");
  const { claimedPid, sparePid } = JSON.parse(out.trim().split("\n").pop()!) as { claimedPid: number; sparePid: number };
  assert.equal(await waitDead(sparePid), true, "the unclaimed spare was ended on exit");
  assert.equal(await waitDead(claimedPid), true, "the claimed agent was closed by its owner");
});
