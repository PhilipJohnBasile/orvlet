// Row 3125 (specs/managed-policy.md, "Administrator switches"): with allowWebhookIntake:false the
// local webhook never listens and the automation says why; the control run (allowed) listens.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { OrvletAutomation } from "@orvlet/shared";
import { createAutomationEventMonitor } from "../src/session/automationEventMonitor.js";

const automation = {
  automationId: "hook-1",
  workspacePath: "/work",
  eventTrigger: { kind: "webhook", tokenHash: "a".repeat(64) },
} as OrvletAutomation;
const entries = [{ automation, eventState: {}, running: false }];

function build(webhookIntakeAllowed?: () => Promise<boolean>) {
  const errors: Array<string | null> = [];
  let starts = 0;
  const monitor = createAutomationEventMonitor({
    github: { getPullRequest: async () => assert.fail("poll"), getChecks: async () => assert.fail("poll"), getReviews: async () => assert.fail("poll") },
    state: { setEventState: async () => {}, setEventError: async (_id, error) => { errors.push(error); }, isRunning: async () => false },
    onFire: async () => true,
    readPollIntervalSeconds: async () => 60,
    readWebhookPort: async () => 12345,
    startWebhookServer: async () => { starts += 1; return { port: 12345, close: async () => {} }; },
    mailSource: null,
    ...(webhookIntakeAllowed ? { webhookIntakeAllowed } : {}),
  });
  return { monitor, errors, starts: () => starts };
}

test("allowWebhookIntake:false: no listener, a plain reason (control: allowed listens)", async () => {
  const control = build(async () => true);
  await control.monitor.sync(entries);
  assert.equal(control.starts(), 1, "control: the webhook listens when allowed");
  await control.monitor.dispose();

  const blocked = build(async () => false);
  await blocked.monitor.sync(entries);
  assert.equal(blocked.starts(), 0, "the administrator's switch keeps the listener closed");
  assert.ok(blocked.errors.includes("Not allowed by your administrator."), JSON.stringify(blocked.errors));
  await blocked.monitor.dispose();
});

test("the default reads the administrator's managed requirements file", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row3125-hook-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "managed-requirements.json");
  const saved = process.env.ORVLET_MANAGED_REQUIREMENTS_FILE;
  process.env.ORVLET_MANAGED_REQUIREMENTS_FILE = file;
  t.after(() => { if (saved === undefined) delete process.env.ORVLET_MANAGED_REQUIREMENTS_FILE; else process.env.ORVLET_MANAGED_REQUIREMENTS_FILE = saved; });
  await writeFile(file, JSON.stringify({ version: 1, allowWebhookIntake: false }));
  const blocked = build();
  await blocked.monitor.sync(entries);
  assert.equal(blocked.starts(), 0);
  await blocked.monitor.dispose();
  await writeFile(file, JSON.stringify({ version: 1 }));
  const allowed = build();
  await allowed.monitor.sync(entries);
  assert.equal(allowed.starts(), 1);
  await allowed.monitor.dispose();
});
