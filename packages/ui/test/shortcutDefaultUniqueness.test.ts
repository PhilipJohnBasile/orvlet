// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/shortcutDefaultUniqueness.test.ts
// specs/keyboard-navigation.md (Conflicts): no two commands share a default key on macOS or on
// Windows/Linux, per channel scope, including the macOS-only menu accelerators and the accelerators
// Electron's menu roles bring along.
import assert from "node:assert/strict";
import test from "node:test";
import {
  MACOS_MENU_DEFAULT_BINDINGS,
  resolveMacosMenuDefaultBinding,
  SHORTCUT_COMMANDS,
  type ShortcutCommandId,
} from "@orvlet/shared";
import { checkShortcutBindingConflict, isSamePhysicalBinding } from "../src/shortcuts/conflicts.js";

const APPLE = { platform: "MacIntel", userAgent: "Macintosh" };
const WINDOWS = { platform: "Win32", userAgent: "Windows NT 10.0; Win64; x64" };
const LINUX = { platform: "Linux x86_64", userAgent: "X11; Linux x86_64" };

/** Accelerators of the Electron menu roles Orvlet's application menu registers (Electron 41). */
const ROLE_ACCELERATORS = {
  apple: [
    "CmdOrCtrl+h", // Hide
    "CmdOrCtrl+Alt+h", // Hide Others
    "CmdOrCtrl+q", // Quit
    "CmdOrCtrl+m", // Minimize
    "CmdOrCtrl+Ctrl+f", // Toggle Full Screen
    "CmdOrCtrl+Alt+i", // Toggle Developer Tools
    "CmdOrCtrl+Alt+Shift+v", // Paste and Match Style
  ],
  // Minimize (Ctrl+M) and Close (Ctrl+W) are registered without an accelerator off macOS.
  other: ["F11", "CmdOrCtrl+Shift+i", "CmdOrCtrl+Alt+Shift+v"],
};

interface Binding {
  owner: string;
  binding: string;
}

function defaultsFor(isApple: boolean, scope: "global" | "composer"): Binding[] {
  const bindings: Binding[] = [];
  for (const entry of SHORTCUT_COMMANDS) {
    if ((entry.scope ?? "global") !== scope) continue;
    for (const binding of entry.defaultBindings) bindings.push({ owner: entry.id, binding });
    const macosMenu = MACOS_MENU_DEFAULT_BINDINGS[entry.id];
    if (isApple && scope === "global" && macosMenu) bindings.push({ owner: entry.id, binding: macosMenu });
  }
  return bindings;
}

for (const [name, platformInfo] of [
  ["macOS", APPLE],
  ["Windows", WINDOWS],
  ["Linux", LINUX],
] as const) {
  const isApple = platformInfo === APPLE;
  for (const scope of ["global", "composer"] as const) {
    test(`${name} ${scope} defaults: no two commands share a physical key`, () => {
      const bindings = defaultsFor(isApple, scope);
      assert.ok(bindings.length > 0);
      const collisions: string[] = [];
      bindings.forEach((a, index) => {
        for (const b of bindings.slice(index + 1)) {
          if (isSamePhysicalBinding(a.binding, b.binding, { platformInfo })) {
            collisions.push(`${a.owner} ${a.binding} = ${b.owner} ${b.binding}`);
          }
        }
      });
      assert.deepEqual(collisions, []);
    });
  }

  test(`${name} defaults pass the conflict check and avoid menu role accelerators`, () => {
    const roles = isApple ? ROLE_ACCELERATORS.apple : ROLE_ACCELERATORS.other;
    for (const { owner, binding } of defaultsFor(isApple, "global")) {
      const commandId = owner as ShortcutCommandId;
      // macOS-only menu accelerators are not defaults of the registry, so the check sees them as free.
      assert.equal(checkShortcutBindingConflict(commandId, binding, undefined, { platformInfo }), null, `${owner} ${binding}`);
      for (const role of roles) {
        assert.equal(isSamePhysicalBinding(binding, role, { platformInfo }), false, `${owner} ${binding} vs role ${role}`);
      }
    }
  });
}

test("every macOS menu accelerator applies while the user has not rebound anything", () => {
  for (const commandId of Object.keys(MACOS_MENU_DEFAULT_BINDINGS) as ShortcutCommandId[]) {
    assert.equal(resolveMacosMenuDefaultBinding(commandId, undefined), MACOS_MENU_DEFAULT_BINDINGS[commandId], commandId);
  }
});
