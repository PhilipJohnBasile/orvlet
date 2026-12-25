// Row 1514 (specs/trusted-contact.md): trusted contact rules and the Main draft handler. The
// contact, its acceptance and removal are the user's; Orvlet only opens a draft in Mail or
// Messages that the user reviewed, with the contact taken from stored settings, never sent.
// Run: pnpm exec tsx --test tests/trusted-contact-row1514.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeTrustedContactAddress,
  trustedContactCheckInText,
  trustedContactDraftRefusal,
  trustedContactDraftUrl,
  trustedContactInvitationText,
  type TrustedContact,
} from "../packages/shared/src/trusted-contact.ts";
import { appSettingsPatchSchema, appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";
import { createTrustedContactDraftHandler } from "../packages/desktop/src/main/trustedContactMain.ts";

const ACCEPTED: TrustedContact = { name: "Sam Rivera", channel: "email", address: "sam@example.com", status: "accepted", addedAt: 1, invitedAt: 2, acceptedAt: 3 };

test("row 1514: addresses are validated and normalised per channel", () => {
  assert.deepEqual(normalizeTrustedContactAddress("email", " sam@example.com "), { address: "sam@example.com" });
  assert.ok("error" in normalizeTrustedContactAddress("email", "sam@example"));
  assert.ok("error" in normalizeTrustedContactAddress("email", "sam@example.com?bcc=x@evil.example"), "no mailto parameters can ride on the address");
  assert.ok("error" in normalizeTrustedContactAddress("email", "+1 555 010 0199"), "Mail needs an email address");
  assert.deepEqual(normalizeTrustedContactAddress("messages", "+1 (555) 010-0199"), { address: "+15550100199" });
  assert.deepEqual(normalizeTrustedContactAddress("messages", "sam@icloud.com"), { address: "sam@icloud.com" });
  assert.ok("error" in normalizeTrustedContactAddress("messages", "12345"));
  assert.ok("error" in normalizeTrustedContactAddress("messages", ""));
});

test("row 1514: the stored setting reads field-safely; null stays removed", () => {
  const base = appSettingsSchema.parse({});
  assert.equal(base.trustedContact, undefined, "absent by default");
  assert.deepEqual(appSettingsSchema.parse({ trustedContact: ACCEPTED }).trustedContact, ACCEPTED);
  assert.equal(appSettingsSchema.parse({ trustedContact: null }).trustedContact, null);
  const bad = appSettingsSchema.parse({ trustedContact: { ...ACCEPTED, address: "not an address" }, appLockIdleMinutes: 10 });
  assert.equal(bad.trustedContact, undefined, "an invalid stored contact reads as absent");
  assert.equal(bad.appLockIdleMinutes, 10, "other settings are unaffected");
  assert.equal(appSettingsPatchSchema.safeParse({ trustedContact: { ...ACCEPTED, status: "trusted" } }).success, false);
  assert.equal(appSettingsPatchSchema.safeParse({ trustedContact: null }).success, true);
});

test("row 1514: drafts are minimal, refused before acceptance and after removal", () => {
  const invitation = trustedContactInvitationText("Sam Rivera");
  assert.match(invitation.body, /^Hi Sam Rivera,/u);
  assert.match(invitation.body, /Orvlet never contacts you on its own and never shares my conversations/u);
  assert.match(invitation.body, /fine to say no/u);
  const checkIn = trustedContactCheckInText("Sam Rivera");
  assert.equal(checkIn.body, "Hi Sam Rivera,\n\nCould you check in with me when you have a moment? I would appreciate hearing from you.");
  assert.equal(trustedContactDraftRefusal(null, "invitation"), "No trusted contact is set up.");
  assert.equal(trustedContactDraftRefusal(null, "check-in"), "No trusted contact is set up.");
  assert.match(trustedContactDraftRefusal({ ...ACCEPTED, status: "invited" }, "check-in") ?? "", /only after Sam Rivera agreed/u);
  assert.equal(trustedContactDraftRefusal({ ...ACCEPTED, status: "invited" }, "invitation"), null);
  assert.equal(trustedContactDraftRefusal(ACCEPTED, "check-in"), null);
  assert.equal(
    trustedContactDraftUrl(ACCEPTED, { subject: "Checking in", body: "Hi Sam,\n\nCall me & soon?" }),
    "mailto:sam@example.com?subject=Checking%20in&body=Hi%20Sam%2C%0A%0ACall%20me%20%26%20soon%3F",
  );
  assert.equal(trustedContactDraftUrl({ channel: "messages", address: "+15550100199" }, { body: "anything" }), "sms:+15550100199", "Messages gets no text in the URL");
});

function harness(stored: unknown, options: { trusted?: boolean } = {}) {
  const opened: string[] = [];
  const clipboard: string[] = [];
  const warnings: string[] = [];
  const handler = createTrustedContactDraftHandler({
    isTrustedWindowSender: () => options.trusted !== false,
    readTrustedContact: async () => stored,
    openExternal: async (url) => {
      opened.push(url);
    },
    writeClipboard: (text) => clipboard.push(text),
    warn: (message) => warnings.push(message),
  });
  return { handler, opened, clipboard, warnings };
}

test("row 1514: Main opens only reviewed drafts to the stored contact and never logs who it is", async () => {
  const request = { purpose: "check-in", subject: "Checking in", body: "Hi Sam, could you call me?", reviewed: true };
  const untrusted = harness(ACCEPTED, { trusted: false });
  assert.deepEqual(await untrusted.handler({}, request), { opened: false, copied: false, error: "This window cannot prepare messages." });
  assert.deepEqual(untrusted.opened, []);

  const unreviewed = harness(ACCEPTED);
  const refusedUnreviewed = await unreviewed.handler({}, { ...request, reviewed: false });
  assert.equal(refusedUnreviewed.opened, false);
  assert.deepEqual(unreviewed.opened, []);

  const redirect = harness(ACCEPTED);
  const redirected = await redirect.handler({}, { ...request, address: "attacker@evil.example" });
  assert.equal(redirected.opened, false, "a request naming an address is invalid: the address comes from settings only");
  assert.deepEqual(redirect.opened, []);

  const mail = harness(ACCEPTED);
  assert.deepEqual(await mail.handler({}, request), { opened: true, copied: false, app: "Mail" });
  assert.deepEqual(mail.opened, ["mailto:sam@example.com?subject=Checking%20in&body=Hi%20Sam%2C%20could%20you%20call%20me%3F"]);
  assert.deepEqual(mail.clipboard, [], "Mail drafts never touch the clipboard");

  const messages = harness({ ...ACCEPTED, channel: "messages", address: "+15550100199" });
  assert.deepEqual(await messages.handler({}, request), { opened: true, copied: true, app: "Messages" });
  assert.deepEqual(messages.opened, ["sms:+15550100199"]);
  assert.deepEqual(messages.clipboard, ["Hi Sam, could you call me?"]);

  const pending = harness({ ...ACCEPTED, status: "invited" });
  const refusedPending = await pending.handler({}, request);
  assert.match(refusedPending.error ?? "", /only after Sam Rivera agreed/u);
  assert.deepEqual(pending.opened, []);

  const removed = harness(null);
  assert.deepEqual(await removed.handler({}, request), { opened: false, copied: false, error: "No trusted contact is set up." });
  assert.deepEqual(removed.opened, []);

  const broken = harness({ ...ACCEPTED, address: "nope" });
  assert.equal((await broken.handler({}, request)).opened, false, "an invalid stored contact is treated as none");

  for (const run of [untrusted, unreviewed, redirect, mail, messages, pending, removed, broken]) {
    for (const warning of run.warnings) assert.doesNotMatch(warning, /Sam|sam@|5550100199|call me/u, `no private data in logs: ${warning}`);
  }
});
