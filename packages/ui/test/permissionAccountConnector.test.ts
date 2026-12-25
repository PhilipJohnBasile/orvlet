// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/permissionAccountConnector.test.ts
// AccountRead / AccountWrite approvals (specs/account-connectors.md, "Approvals"): the prompt
// names the account by the label and identity Orvlet resolved from the Host's list (`resolved`),
// the operation and the exact resource, and a write shows the complete message or post.
import assert from "node:assert/strict";
import test from "node:test";
import { describePermissionRequest } from "../src/lib/permissionPresentation.js";
import { describeAccountConnectorRequest } from "../src/lib/permissionAccountConnector.js";

const resolvedSlack = { label: "Team Slack", kind: "slack", identity: "Fixture Team / fixture-user", resource: "channel/C0FIXTURE01" };

test("a Slack read names the resolved account and channel", () => {
  const presentation = describeAccountConnectorRequest("AccountRead", { account: "acct-0123456789ab", operation: "slack_history", channel: "C0FIXTURE01", resolved: resolvedSlack });
  assert.equal(presentation.category, "accountConnector");
  assert.deepEqual(presentation.action, { id: "permission.action.account.slackHistory", values: { account: "Team Slack (Fixture Team / fixture-user)" } });
  assert.deepEqual(
    presentation.targets.map((target) => target.value),
    ["Team Slack (Fixture Team / fixture-user)", "channel/C0FIXTURE01"],
  );
  assert.equal(presentation.highRisk, undefined);
});

test("a Slack post shows the channel and the complete text, and is high risk", () => {
  const presentation = describeAccountConnectorRequest("AccountWrite", { account: "acct-0123456789ab", operation: "slack_post", channel: "C0FIXTURE01", text: "Standup moved to 10", resolved: resolvedSlack });
  assert.deepEqual(presentation.action, { id: "permission.action.account.slackPost", values: { account: "Team Slack (Fixture Team / fixture-user)" } });
  assert.equal(presentation.targets[1]?.value, "C0FIXTURE01");
  assert.equal(presentation.code, "Standup moved to 10");
  assert.equal(presentation.highRisk, true);
});

test("a CardDAV contact search names the resolved address book resource and its query", () => {
  const resolvedContact = { label: "Work contacts", kind: "carddav", identity: "Fixture Contacts at 127.0.0.1", resource: "contacts" };
  const presentation = describeAccountConnectorRequest("AccountRead", { account: "acct-0123456789ab", operation: "contact_search", query: "Ångström", resolved: resolvedContact });
  assert.deepEqual(presentation.action, { id: "permission.action.account.contactSearch", values: { account: "Work contacts (Fixture Contacts at 127.0.0.1)" } });
  assert.deepEqual(presentation.targets.map((target) => target.value), ["Work contacts (Fixture Contacts at 127.0.0.1)", "contacts", "Ångström"]);
});

test("a CardDAV contact update shows the contact and the fields it replaces, and is high risk", () => {
  const resolvedContact = { label: "Work contacts", kind: "carddav", identity: "Fixture Contacts at 127.0.0.1", resource: "contact/https://contacts.example.test/contacts/zoe.vcf" };
  const presentation = describeAccountConnectorRequest("AccountWrite", {
    account: "acct-0123456789ab",
    operation: "contact_update",
    id: "https://contacts.example.test/contacts/zoe.vcf",
    expectedEtag: '"e1"',
    name: "Zoë Ångström",
    emails: ["zoe@example.test"],
    phones: ["+46 8 555 0101"],
    note: "=1+1 is text",
    resolved: resolvedContact,
  });
  assert.deepEqual(presentation.action, { id: "permission.action.account.contactUpdate", values: { account: "Work contacts (Fixture Contacts at 127.0.0.1)" } });
  assert.equal(presentation.targets[1]?.value, "Zoë Ångström");
  assert.match(presentation.code ?? "", /Email: zoe@example\.test/u);
  assert.match(presentation.code ?? "", /Phone: \+46 8 555 0101/u);
  assert.match(presentation.code ?? "", /Note: =1\+1 is text/u);
  assert.equal(presentation.highRisk, true);
});

test("a mail send lists the recipients, the subject and the body; the generic presenter routes account tools here", () => {
  const input = { account: "acct-0123456789ab", operation: "mail_send", to: ["carol@example.test"], cc: ["dave@example.test"], subject: "Re: Lunch", body: "Yes.", resolved: { label: "Work mail", kind: "mail", resource: "mail_send/carol@example.test, dave@example.test" } };
  const presentation = describePermissionRequest({ toolName: "AccountWrite", input } as never);
  assert.equal(presentation.category, "accountConnector");
  assert.deepEqual(
    presentation.targets.map((target) => target.value),
    ["Work mail", "carol@example.test, cc dave@example.test", "Re: Lunch"],
  );
  assert.equal(presentation.code, "Yes.");
});
