/**
 * Hardware buddy over Bluetooth LE (specs/ble-hardware-buddy.md): what Settings shows. Pure.
 */
export interface BleBuddyState {
  supported: boolean;
  helperAvailable: boolean;
  enabled: boolean;
  /** CoreBluetooth state once the helper runs: poweredOn, poweredOff, unauthorized, unsupported… */
  bluetooth: string | null;
  scanning: boolean;
  devices: Array<{ id: string; name: string; rssi: number }>;
  connected: { id: string; name: string } | null;
  problem?: string;
}

/** The status line under the switch. Pure. */
export function describeBleBuddyState(state: BleBuddyState): string {
  if (!state.supported) return "The hardware buddy is available on macOS only.";
  if (!state.helperAvailable) return "This build does not include the hardware buddy helper (it needs a Swift toolchain to build).";
  if (!state.enabled) return "Off. When on, Scan asks macOS for Bluetooth access the first time.";
  if (state.problem) return state.problem;
  if (state.connected) return `Connected to ${state.connected.name}. It shows task status; its buttons show Orvlet or the task that needs you.`;
  if (state.scanning) return "Scanning for Orvlet Buddy devices…";
  if (state.devices.length > 0) return "Choose a device to connect.";
  return "No device connected. Scan looks for devices that offer the Orvlet Buddy service.";
}
