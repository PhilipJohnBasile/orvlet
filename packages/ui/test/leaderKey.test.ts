// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/leaderKey.test.ts
// specs/keyboard-navigation.md, "Leader key" (row 1663): resolution, save-time conflicts and the
// overlay dispatch. CmdOrCtrl is Cmd where Node's navigator reports an Apple platform, else Ctrl.
import assert from "node:assert/strict";
import test from "node:test";
import {
  checkLeaderKeyConflict,
  DEFAULT_LEADER_BINDINGS,
  isLeaderBindableCommand,
  leaderSecondKeyFromEvent,
  resolveLeader,
  resolveLeaderBindings,
} from "../src/shortcuts/leaderKey.ts";
import { useLeaderOverlayStore } from "../src/shortcuts/leaderOverlayStore.ts";
import { handleLeaderKeydown } from "../src/shortcuts/LeaderKeyOverlay.tsx";
import { isAppleKeyboardPlatform } from "../src/lib/keyboardShortcuts.ts";

const PRIMARY = isAppleKeyboardPlatform() ? { metaKey: true } : { ctrlKey: true };

test("leader resolution: off by default, default bindings, bad entries ignored", () => {
  assert.deepEqual(resolveLeader(undefined), { key: null, bindings: DEFAULT_LEADER_BINDINGS, conflict: null });
  assert.equal(resolveLeader({ key: null }).key, null);
  assert.equal(resolveLeader({ key: "CmdOrCtrl+g" }).key, "CmdOrCtrl+g");
  assert.deepEqual(
    resolveLeaderBindings({ bindings: { S: "openSettings", zz: "toggleSidebar", q: "notACommand", c: "composerClearDraft", n: "newTask", "1": "toggleTerminal" } }),
    { s: "openSettings", "1": "toggleTerminal" },
  );
  assert.deepEqual(resolveLeaderBindings({ bindings: {} }), {}, "an explicitly emptied map stays empty");
  assert.equal(isLeaderBindableCommand("openSettings"), true);
  assert.equal(isLeaderBindableCommand("newTask"), false, "menu-only");
  assert.equal(isLeaderBindableCommand("composerSend"), false, "composer-scoped");
});

test("leader key conflicts are reported on save", () => {
  assert.equal(checkLeaderKeyConflict("CmdOrCtrl+g"), null);
  assert.deepEqual(checkLeaderKeyConflict("g"), { kind: "no-modifier", binding: "g" });
  assert.deepEqual(checkLeaderKeyConflict("Shift+g"), { kind: "no-modifier", binding: "Shift+g" });
  assert.deepEqual(checkLeaderKeyConflict("CmdOrCtrl+c"), { kind: "reserved", binding: "CmdOrCtrl+c" });
  assert.deepEqual(checkLeaderKeyConflict("CmdOrCtrl+b"), { kind: "occupied", binding: "CmdOrCtrl+b", ownerCommandId: "toggleSidebar" });
  // Composer-scoped and menu bindings count too.
  assert.deepEqual(checkLeaderKeyConflict("Ctrl+r"), { kind: "occupied", binding: "Ctrl+r", ownerCommandId: "composerSearchPromptHistory" });
  assert.deepEqual(checkLeaderKeyConflict("CmdOrCtrl+n"), { kind: "occupied", binding: "CmdOrCtrl+n", ownerCommandId: "newTask" });
  // A rebinding frees the key; a stored conflicting key is not used.
  assert.equal(checkLeaderKeyConflict("CmdOrCtrl+b", { toggleSidebar: [] }), null);
  const stale = resolveLeader({ key: "CmdOrCtrl+j" });
  assert.equal(stale.key, null);
  assert.deepEqual(stale.conflict, { kind: "occupied", binding: "CmdOrCtrl+j", ownerCommandId: "toggleTerminal" });
});

test("second keys come from the physical key", () => {
  assert.equal(leaderSecondKeyFromEvent({ key: "ß", code: "KeyS" }), "s");
  assert.equal(leaderSecondKeyFromEvent({ key: "!", code: "Digit1" }), "1");
  assert.equal(leaderSecondKeyFromEvent({ key: "ArrowUp", code: "ArrowUp" }), null);
});

function keydown(init: Partial<KeyboardEvent> & { key: string }) {
  const event = {
    code: "", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, repeat: false, isComposing: false,
    defaultPrevented: false, propagationStopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.propagationStopped = true; },
    ...init,
  };
  return event as unknown as KeyboardEvent & { defaultPrevented: boolean; propagationStopped: boolean };
}

test("overlay dispatch: leader opens, a bound key runs, an unbound key keeps it open, Escape closes", () => {
  const leader = resolveLeader({ key: "CmdOrCtrl+g", bindings: { s: "openSettings" } });
  const ran: string[] = [];
  const run = (id: string) => (ran.push(id), true);
  const describe = (id: string) => id;
  const store = useLeaderOverlayStore;
  store.getState().close();

  const plain = keydown({ key: "s", code: "KeyS" });
  handleLeaderKeydown(plain, leader, run, describe);
  assert.equal(plain.defaultPrevented, false, "closed overlay leaves other keys alone");

  const open = keydown({ key: "g", code: "KeyG", ...PRIMARY });
  handleLeaderKeydown(open, leader, run, describe);
  assert.equal(store.getState().open, true);
  assert.equal(open.defaultPrevented && open.propagationStopped, true);

  handleLeaderKeydown(keydown({ key: "Shift", code: "ShiftLeft", shiftKey: true }), leader, run, describe);
  assert.equal(store.getState().notice, null, "modifier presses are ignored");

  const unbound = keydown({ key: "z", code: "KeyZ" });
  handleLeaderKeydown(unbound, leader, run, describe);
  assert.equal(store.getState().open, true);
  assert.equal(store.getState().notice, "No command on Z.");
  assert.equal(unbound.defaultPrevented, true, "the key does not reach the composer");

  handleLeaderKeydown(keydown({ key: "s", code: "KeyS" }), leader, run, describe);
  assert.deepEqual(ran, ["openSettings"]);
  assert.equal(store.getState().open, false);

  handleLeaderKeydown(keydown({ key: "g", code: "KeyG", ...PRIMARY }), leader, run, describe);
  handleLeaderKeydown(keydown({ key: "Escape", code: "Escape" }), leader, run, describe);
  assert.equal(store.getState().open, false);
  assert.deepEqual(ran, ["openSettings"]);

  const off = resolveLeader({ key: null });
  const pressed = keydown({ key: "g", code: "KeyG", ...PRIMARY });
  handleLeaderKeydown(pressed, off, run, describe);
  assert.equal(store.getState().open, false);
  assert.equal(pressed.defaultPrevented, false, "off: the key keeps its other meaning");
});
