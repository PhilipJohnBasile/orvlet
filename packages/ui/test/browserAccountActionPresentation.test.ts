// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/browserAccountActionPresentation.test.ts
// specs/browser-account-actions-v153-row-1374.md and specs/tool-approvals.md ("Account steps in a web
// page"): the approval for a held account step names the site, the field and the step, is high risk,
// and never shows a typed value (none is sent).
import assert from "node:assert/strict";
import test from "node:test";
import enUS from "../src/i18n/locales/en-US.js";
import { describePermissionRequest, formatPermissionTitle } from "../src/lib/permissionPresentation.js";

const messages = enUS as Record<string, string>;
function format(descriptor: { id: string }, values?: Record<string, string | number>): string {
  let text = messages[descriptor.id] ?? descriptor.id;
  for (const [key, value] of Object.entries(values ?? {})) text = text.replace(`{${key}}`, String(value));
  return text;
}

test("a held password change reads as one account step on the site, kept with the user", () => {
  const presentation = describePermissionRequest({
    toolName: "BrowserAccountAction",
    input: {
      accountAction: {
        kind: "password-field",
        origin: "https://accounts.example.test",
        target: "New password",
        step: "type into",
      },
    },
  });
  assert.equal(presentation.category, "browser");
  assert.equal(presentation.highRisk, true, "high risk: remote control and chat channels send it to the Mac");
  assert.equal(formatPermissionTitle(presentation, format), "Let Orvlet do this account step in the browser?");
  assert.equal(format(presentation.action), "Do one account step on a website");
  assert.match(format(presentation.risk), /changing a password .* stay with you, whatever this task's mode and rules allow/u);
  assert.deepEqual(
    presentation.targets.map((target) => [format(target.label), target.value]),
    [
      ["Site", "https://accounts.example.test"],
      ["Field", 'Password field ("New password")'],
      ["Step", "type into"],
    ],
  );
});

test("every kind has a plain label and a submit without a label shows only the kind", () => {
  const kinds: Record<string, string> = {
    "password-field": "Password field",
    "verification-code-field": "Verification code field",
    "payment-card-field": "Payment card field",
    "account-form-submit": "Sign-in or account form",
    "page-script-on-account-page": "Page with a password or card field",
  };
  for (const [kind, label] of Object.entries(kinds)) {
    const presentation = describePermissionRequest({
      toolName: "BrowserAccountAction",
      input: { accountAction: { kind, origin: "https://shop.example.test", target: "", step: "click" } },
    });
    const field = presentation.targets.find((target) => format(target.label) === "Field");
    assert.equal(field?.value, label, kind);
  }
});
