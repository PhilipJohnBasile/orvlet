import {
  APPLE_CONNECTOR_PERMISSION,
  type AppleConnectorAuthorization,
  type AppleConnectorId,
  type AppleConnectorsStatus,
} from "@orvlet/shared";

/** How Settings → Connectors describes the macOS privacy state (specs/apple-connectors.md). */
export function describeAuthorization(state: AppleConnectorAuthorization | undefined): {
  text: string;
  tone: "green" | "amber" | "muted";
} {
  switch (state) {
    case "granted":
      return { text: "Access granted", tone: "green" };
    case "notDetermined":
      return { text: "Not requested yet", tone: "amber" };
    case "writeOnly":
      return { text: "Add-only access; full access needed", tone: "amber" };
    case "denied":
      return { text: "Denied in System Settings", tone: "amber" };
    case "restricted":
      return { text: "Restricted on this Mac", tone: "amber" };
    case "unknown":
      return { text: "Checked while the app is open", tone: "muted" };
    default:
      return { text: "Unknown", tone: "muted" };
  }
}

/** The state line of one connector, by the kind of permission it needs. Pure. */
export function describeConnectorAuthorization(
  connector: AppleConnectorId,
  state: AppleConnectorAuthorization | undefined,
): { text: string; tone: "green" | "amber" | "muted" } {
  const permission = APPLE_CONNECTOR_PERMISSION[connector];
  if (permission === "none") return { text: "No macOS permission needed", tone: "green" };
  if (permission === "full-disk-access") {
    return state === "granted"
      ? { text: "Full Disk Access granted", tone: "green" }
      : state === undefined
        ? { text: "Unknown", tone: "muted" }
        : { text: "Full Disk Access not granted", tone: "amber" };
  }
  return describeAuthorization(state);
}

/** Whether Request access (or Allow sending, for Messages) can show a macOS prompt. Pure. */
export function canRequestConnectorAccess(
  connector: AppleConnectorId,
  state: AppleConnectorAuthorization | undefined,
  sendState?: AppleConnectorAuthorization,
): boolean {
  const permission = APPLE_CONNECTOR_PERMISSION[connector];
  if (permission === "none") return false;
  if (permission === "full-disk-access") return sendState === "notDetermined" || sendState === "unknown";
  if (permission === "automation") return state === "notDetermined" || state === "unknown";
  return state === "notDetermined";
}

/** Extra text under a connector's permission row. Pure. */
export function connectorPermissionNote(
  connector: AppleConnectorId,
  sendState?: AppleConnectorAuthorization,
): string | null {
  const permission = APPLE_CONNECTOR_PERMISSION[connector];
  if (permission === "automation") {
    return "Automation permission. macOS reports it only while the app is open; Request access opens the app in the background and asks.";
  }
  if (permission === "full-disk-access") {
    return `Reading needs Full Disk Access, which macOS never asks for: add Orvlet in System Settings. Sending: ${describeAuthorization(sendState).text.toLowerCase()}; refused while Work offline is on.`;
  }
  if (connector === "maps") return "Searches are sent to Apple Maps, so they are refused while Work offline is on.";
  if (connector === "shortcuts") return "Running a shortcut is refused while Work offline is on.";
  return null;
}

export function connectorUnavailableMessage(status: AppleConnectorsStatus): string | null {
  if (!status.supported) return status.unsupportedReason ?? "Apple data connectors are not supported here.";
  if (!status.helperAvailable) {
    return "This build does not include the Apple data helper. Build it with `pnpm --filter @orvlet/desktop prepare:apple-data` (needs the Xcode command line tools), then restart Orvlet.";
  }
  return null;
}

