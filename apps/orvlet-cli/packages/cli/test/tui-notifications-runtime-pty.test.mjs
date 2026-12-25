// specs/tui.md: stock built CLI/runtime, real private PTY, scripted keyless loopback provider.
// Synthetic focus reports verify the production parser route; native notification delivery is separate.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const execute = promisify(execFile);
const repository = fileURLToPath(new URL("../../../../../", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/tui-notifications-runtime-pty.py", import.meta.url));

test("stock CLI notifications obey genuine runtime outcomes, focus reports, approvals and cold saved preferences", { timeout: 260_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row1002-runtime-"));
  try {
    const output = join(root, "run");
    const { stdout } = await execute("python3", [fixture, process.execPath, repository, output], {
      timeout: 220_000, maxBuffer: 1_000_000,
    });
    assert.equal(JSON.parse(stdout.trim()).passed, true);
    const result = JSON.parse(await readFile(join(output, "report.json"), "utf8"));
    assert.equal(result.checks.length, 16);
    assert.ok(result.checks.every((check) => check.passed === true));
    assert.equal(result.nativeAcceptance, "NOT_RUN");
    assert.equal(result.isolation.binding, "127.0.0.1");
    assert.equal(result.firstProcessExit.groupClosed, true);
    assert.ok([0, 130].includes(result.firstProcessExit.exitCode));
    assert.deepEqual(result.firstProcessExit.signals, []);
    assert.equal(result.cleanup.groupClosed, true);
    assert.equal(result.cleanup.normal, true);
    assert.deepEqual(result.cleanup.signals, []);
    assert.equal(result.cleanup.providerClosed, true);
    assert.equal(result.cleanup.providerThreadClosed, true);
    assert.equal(result.cleanup.ptyClosed, true);
    assert.deepEqual(result.cleanup.errors, []);
    assert.notEqual(result.cleanup.groupProbeUnknown, true);
    const requests = JSON.parse(await readFile(join(output, "provider-requests.json"), "utf8"));
    assert.ok(requests.some((request) => request.fixtureHTTPStatus === 400));
    assert.ok(requests.some((request) => request.lastTool === "Denied in TUI"));
    assert.ok(requests.every((request) => request.authorizationPresent === false));
  } finally {
    // Preserve raw success/failure and natural-shutdown evidence for coordinator review.
    console.error(`Row1002 runtime evidence: ${root}`);
  }
});
