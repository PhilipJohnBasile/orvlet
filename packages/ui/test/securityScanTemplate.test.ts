// Run with: pnpm --dir packages/ui exec tsx --test test/securityScanTemplate.test.ts
// specs/security-scan.md, "Scheduled scans": the bundled daily template compares with the baseline,
// reports only new findings, never records the baseline and only prefills a draft.
import assert from "node:assert/strict";
import test from "node:test";
import {
  BUNDLED_AUTOMATION_TEMPLATES,
  materializeScheduledTemplateDraft,
} from "../src/settings/automationTemplateCatalog.js";

test("the daily security scan template reports only new findings against the baseline", () => {
  const template = BUNDLED_AUTOMATION_TEMPLATES.find((item) => item.id === "daily-security-scan-new-findings");
  assert.ok(template, "template is bundled");
  assert.equal(template.cronExpr, "0 8 * * *");
  assert.match(template.prompt, /security_scan on the whole workspace with baseline \.orvlet\/security-baseline\.json/u);
  assert.match(template.prompt, /Report only the new findings/u);
  assert.match(template.prompt, /Do not modify any files and do not record the baseline\./u);
  assert.deepEqual(materializeScheduledTemplateDraft(template), {
    templateId: template.id,
    title: "Daily security scan (new findings only)",
    cronExpr: "0 8 * * *",
    prompt: template.prompt,
    // Plan mode never approves an edit and refuses security_baseline without asking.
    mode: "plan",
  });
  const other = BUNDLED_AUTOMATION_TEMPLATES.find((item) => item.id === "daily-repository-summary")!;
  assert.equal("mode" in materializeScheduledTemplateDraft(other), false, "other templates keep the editor default");
  assert.equal(new Set(BUNDLED_AUTOMATION_TEMPLATES.map((item) => item.id)).size, BUNDLED_AUTOMATION_TEMPLATES.length);
});
