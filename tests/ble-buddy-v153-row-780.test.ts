// Row 780 focused regression: events from a stopped hardware-buddy helper must not leak into a
// replacement helper's state or trigger a task/show action.
import assert from "node:assert/strict";
import test from "node:test";
import {
  createBleBuddy,
  type BuddyButtonAction,
  type BuddyProcess,
} from "../packages/desktop/src/main/desktopBleBuddy.ts";

const DEVICE = "0B2C4D6E-8F10-4A12-B314-516171819202";

class ScriptedProcess implements BuddyProcess {
  private lineListener: (line: string) => void = () => {};
  private exitListener: (code: number | null) => void = () => {};
  readonly writes: Array<Record<string, unknown>> = [];
  killed = false;

  write(line: string): void {
    this.writes.push(JSON.parse(line) as Record<string, unknown>);
  }

  onLine(listener: (line: string) => void): void {
    this.lineListener = listener;
  }

  onExit(listener: (code: number | null) => void): void {
    this.exitListener = listener;
  }

  kill(): void {
    this.killed = true;
  }

  emit(event: Record<string, unknown>): void {
    this.lineListener(JSON.stringify(event));
  }

  exit(code: number | null = 0): void {
    this.exitListener(code);
  }
}

test("late events from a stopped helper cannot affect a replacement buddy process", () => {
  const children: ScriptedProcess[] = [];
  const buttons: BuddyButtonAction[] = [];
  const buddy = createBleBuddy({
    helperPath: () => "/r/orvlet-ble-buddy",
    spawn: () => {
      const child = new ScriptedProcess();
      children.push(child);
      return child;
    },
    onButton: (action) => buttons.push(action),
    onDeviceChosen: () => {},
  });

  buddy.applySettings({ enabled: true });
  buddy.scan();
  const oldChild = children[0];
  assert.ok(oldChild);
  buddy.applySettings({ enabled: false });
  buddy.applySettings({ enabled: true });
  buddy.scan();
  const currentChild = children[1];
  assert.ok(currentChild);

  oldChild.emit({ event: "connected", id: DEVICE, name: "Old buddy" });
  oldChild.emit({ event: "button", action: "open" });
  assert.equal(buddy.state().connected, null);
  assert.deepEqual(buttons, []);

  currentChild.emit({ event: "device", id: DEVICE, name: "Current buddy", rssi: -42 });
  buddy.connect(DEVICE);
  currentChild.emit({ event: "connected", id: DEVICE, name: "Current buddy" });
  currentChild.emit({ event: "button", action: "show" });
  assert.deepEqual(buddy.state().connected, { id: DEVICE, name: "Current buddy" });
  assert.deepEqual(buttons, ["show"]);
  assert.equal(oldChild.killed, true);
});
