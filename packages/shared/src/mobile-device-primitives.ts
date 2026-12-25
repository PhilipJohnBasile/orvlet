/**
 * Dependency-free platform and identifier primitives shared by mobile-device contracts.
 */
export type MobileDevicePlatform = "ios" | "android";

/** Android key names accepted by the `key` action, mapped to `input keyevent` codes. */
export const ANDROID_KEY_EVENTS: Readonly<Record<string, string>> = {
  home: "KEYCODE_HOME",
  back: "KEYCODE_BACK",
  enter: "KEYCODE_ENTER",
  delete: "KEYCODE_DEL",
  tab: "KEYCODE_TAB",
  escape: "KEYCODE_ESCAPE",
  menu: "KEYCODE_MENU",
  app_switch: "KEYCODE_APP_SWITCH",
  power: "KEYCODE_POWER",
  volume_up: "KEYCODE_VOLUME_UP",
  volume_down: "KEYCODE_VOLUME_DOWN",
  dpad_up: "KEYCODE_DPAD_UP",
  dpad_down: "KEYCODE_DPAD_DOWN",
  dpad_left: "KEYCODE_DPAD_LEFT",
  dpad_right: "KEYCODE_DPAD_RIGHT",
};

const UDID = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/u;
const EMULATOR_SERIAL = /^emulator-\d{4,5}$/u;

export function isIosSimulatorUdid(value: string): boolean {
  return UDID.test(value);
}

export function isAndroidEmulatorSerial(value: string): boolean {
  return EMULATOR_SERIAL.test(value);
}
