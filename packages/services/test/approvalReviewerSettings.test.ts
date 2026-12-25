import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSystemService } from "../src/system/systemService.js";

// specs/approval-reviewer.md: the Host writes the user-level file atomically, validates updates,
// and never overwrites a file it cannot read back.
test("approval reviewer settings: default off, written and read back, invalid files kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "orvlet-reviewer-settings-"));
  try {
    const settingsPath = join(base, "cli", "approval-reviewer.json");
    const service = createSystemService({ approvalReviewerSettingsPath: settingsPath });
    const initial = await service.getApprovalReviewerSettings!();
    assert.deepEqual(initial.settings, { version: 1, mode: "off" });

    const saved = await service.setApprovalReviewerSettings!({
      mode: "auto_low_risk",
      timeoutMs: 30_000,
    });
    assert.deepEqual(saved.settings, { version: 1, mode: "auto_low_risk", timeoutMs: 30_000 });
    assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")), saved.settings);
    await service.setApprovalReviewerSettings!({ mode: "auto_review", timeoutMs: 30_000 });
    const reopened = createSystemService({ approvalReviewerSettingsPath: settingsPath });
    assert.equal((await reopened.getApprovalReviewerSettings!()).settings.mode, "auto_review");

    // Review instructions (specs/approval-reviewer.md) are kept, trimmed and bounded.
    const instructed = await service.setApprovalReviewerSettings!({
      mode: "suggest",
      instructions: "  Treat migrations/ as high risk.  ",
    });
    assert.equal(instructed.settings.instructions, "Treat migrations/ as high risk.");
    await assert.rejects(service.setApprovalReviewerSettings!({ mode: "suggest", instructions: "x".repeat(2_001) }));
    await assert.rejects(
      service.setApprovalReviewerSettings!({ mode: "always" } as never),
      /Invalid|invalid/,
    );
    await assert.rejects(
      service.setApprovalReviewerSettings!({ mode: "suggest", timeoutMs: 1 } as never),
    );

    await writeFile(settingsPath, "{ not json");
    const broken = await service.getApprovalReviewerSettings!();
    assert.equal(broken.settings.mode, "off");
    assert.match(broken.error ?? "", /not valid JSON/);
    await assert.rejects(
      service.setApprovalReviewerSettings!({ mode: "suggest" }),
      /Fix or remove/,
    );
    assert.equal(await readFile(settingsPath, "utf8"), "{ not json");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// specs/approval-reviewer.md, "Shell policy": the policy file sits next to the settings file, is
// limited to 8,000 characters, and a mode change keeps the shell policy switch.
test("shell policy: switch kept across mode changes, policy file written, limited and removed", async () => {
  const base = await mkdtemp(join(tmpdir(), "orvlet-reviewer-policy-"));
  try {
    const settingsPath = join(base, "cli", "approval-reviewer.json");
    const policyPath = join(base, "cli", "reviewer-policy.md");
    const service = createSystemService({ approvalReviewerSettingsPath: settingsPath });
    const initial = await service.getApprovalReviewerSettings!();
    assert.deepEqual(initial.policy, { filePath: policyPath, text: "" });

    const on = await service.setApprovalReviewerSettings!({
      mode: "off",
      shellPolicy: "review",
      policyText: "  Never run database migrations.  ",
    });
    assert.equal(on.settings.shellPolicy, "review");
    assert.equal(on.policy?.text, "Never run database migrations.");
    assert.equal(await readFile(policyPath, "utf8"), "Never run database migrations.\n");

    const modeOnly = await service.setApprovalReviewerSettings!({ mode: "suggest", timeoutMs: 20_000 });
    assert.equal(modeOnly.settings.shellPolicy, "review", "an update without shellPolicy keeps it");
    assert.equal(modeOnly.policy?.text, "Never run database migrations.", "and does not touch the policy");

    await assert.rejects(
      service.setApprovalReviewerSettings!({ mode: "off", policyText: "x".repeat(8_001) }),
    );
    await writeFile(policyPath, "y".repeat(8_001));
    const tooLong = await service.getApprovalReviewerSettings!();
    assert.match(tooLong.policy?.error ?? "", /limit is 8,000/);

    const cleared = await service.setApprovalReviewerSettings!({
      mode: "off",
      shellPolicy: "off",
      policyText: "",
    });
    assert.equal(cleared.settings.shellPolicy, undefined);
    assert.equal(cleared.policy?.text, "");
    await assert.rejects(readFile(policyPath, "utf8"), /ENOENT/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// Row 1819 (specs/approval-reviewer.md, "Auto mode rules"): the rules are stored, kept when an update
// omits them, replaced by an object, reset by null; the denial log written by the agent is read back.
test("approval reviewer settings: Auto mode rules are saved, kept, reset, and the denial log is read", async () => {
  const base = await mkdtemp(join(tmpdir(), "orvlet-reviewer-rules-"));
  try {
    const settingsPath = join(base, "cli", "approval-reviewer.json");
    const service = createSystemService({ approvalReviewerSettingsPath: settingsPath });
    const saved = await service.setApprovalReviewerSettings!({
      mode: "auto_review",
      rules: { allow: ["Running make check"], hardDeny: ["Bash(npm publish*)"] },
    });
    assert.deepEqual(saved.settings.rules, { allow: ["Running make check"], hardDeny: ["Bash(npm publish*)"] });
    assert.deepEqual(JSON.parse(await readFile(settingsPath, "utf8")).rules, saved.settings.rules);
    // An update without rules keeps them.
    const kept = await service.setApprovalReviewerSettings!({ mode: "suggest" });
    assert.deepEqual(kept.settings.rules, saved.settings.rules);
    // Replacing one list: a list that is not in the object goes back to its default.
    const replaced = await service.setApprovalReviewerSettings!({ mode: "suggest", rules: { softDeny: ["Pushing to a remote"] } });
    assert.deepEqual(replaced.settings.rules, { softDeny: ["Pushing to a remote"] });
    await assert.rejects(service.setApprovalReviewerSettings!({ mode: "suggest", rules: { hardDeny: ["((("] } }));
    // null resets every list to the defaults.
    const reset = await service.setApprovalReviewerSettings!({ mode: "suggest", rules: null });
    assert.equal(reset.settings.rules, undefined);
    assert.equal("rules" in JSON.parse(await readFile(settingsPath, "utf8")), false);

    // The agent appends refusals next to the settings file; the view lists them.
    assert.deepEqual((await service.getApprovalReviewerSettings!()).recentDenials, []);
    await writeFile(
      join(base, "cli", "approval-reviewer-denials.json"),
      JSON.stringify({
        version: 1,
        denials: [{ at: "2026-10-24T10:00:00.000Z", toolName: "Bash", risk: "high", reason: "Matches your hard-deny rule", subject: "npm publish" }],
      }),
    );
    const view = await service.getApprovalReviewerSettings!();
    assert.equal(view.recentDenials?.length, 1);
    assert.equal(view.recentDenials?.[0]?.subject, "npm publish");
    await writeFile(join(base, "cli", "approval-reviewer-denials.json"), "{ damaged");
    assert.deepEqual((await service.getApprovalReviewerSettings!()).recentDenials, [], "a damaged log never blocks the settings");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
