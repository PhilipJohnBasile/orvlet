// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sshTouchIdSettings.test.ts
// specs/touch-id-ssh-auth.md: Settings says which windows the Touch ID SSH gate applies to and what
// turning it off does to windows opened while it was on.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  SSH_TOUCH_ID_SCOPE_DESCRIPTION,
  SSH_TOUCH_ID_SWITCH_DESCRIPTION,
  SSH_TOUCH_ID_UNAVAILABLE,
  SSH_TOUCH_ID_UNAVAILABLE_WARNING,
  SSH_TOUCH_ID_WINDOWS_NOTE,
} from "../src/settings/SshTouchIdAgentSettingsGroup.tsx";

test("the switch says a change applies to windows opened afterwards, and covers turning it off", () => {
  assert.match(SSH_TOUCH_ID_SWITCH_DESCRIPTION, /applies to Orvlet windows opened afterwards/u);
  assert.match(SSH_TOUCH_ID_SWITCH_DESCRIPTION, /After turning it off, windows opened while it was on cannot sign with SSH until you reopen them\./u);
  assert.match(SSH_TOUCH_ID_WINDOWS_NOTE, /windows opened after you turn this on use it/u);
  assert.match(SSH_TOUCH_ID_WINDOWS_NOTE, /windows already open keep their agent until you close and reopen them/u);
});

test("the old wording that promised every command from now on is gone", async () => {
  const source = await readFile(new URL("../src/settings/SshTouchIdAgentSettingsGroup.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /Commands Orvlet starts from now on/u);
  assert.match(source, /description=\{switchDisabled \? SSH_TOUCH_ID_UNAVAILABLE : SSH_TOUCH_ID_SWITCH_DESCRIPTION\}/u);
  assert.match(source, /\{SSH_TOUCH_ID_WINDOWS_NOTE\}/u);
});

// specs/touch-id-ssh-auth.md, "Setting" and "Touch ID unavailable or locked".
test("turning on needs Touch ID now, turning off never does, and an unavailable Touch ID is explained", async () => {
  const source = await readFile(new URL("../src/settings/SshTouchIdAgentSettingsGroup.tsx", import.meta.url), "utf8");
  assert.match(source, /const switchDisabled = !enabled && status !== null && !available;/u);
  assert.equal(SSH_TOUCH_ID_UNAVAILABLE, "Touch ID is not available on this Mac right now.");
  assert.match(SSH_TOUCH_ID_UNAVAILABLE_WARNING, /signatures with keys that need it fail/u);
  assert.match(SSH_TOUCH_ID_UNAVAILABLE_WARNING, /Unlock Touch ID with your Mac password/u);
  assert.match(source, /\{!available \? <p className="text-ui-sm text-foreground">\{SSH_TOUCH_ID_UNAVAILABLE_WARNING\}<\/p> : null\}/u);
});

// specs/touch-id-ssh-auth.md, "Which keys need Touch ID".
test("the key scope says that unlisted keys sign without Touch ID", () => {
  assert.match(SSH_TOUCH_ID_SCOPE_DESCRIPTION, /Off: every key in your SSH agent needs Touch ID\./u);
  assert.match(SSH_TOUCH_ID_SCOPE_DESCRIPTION, /only the keys you check below need it/u);
  assert.match(SSH_TOUCH_ID_SCOPE_DESCRIPTION, /without Touch ID/u);
});
