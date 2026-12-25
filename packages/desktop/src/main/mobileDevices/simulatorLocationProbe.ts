// Location read-back for the simulator Tools drawer (row 3166, specs/ios-simulator-stream.md, "Tools drawer").
// `simctl location set` can set a point but nothing reports it, so a tiny probe app (compiled on demand with the
// Xcode toolchain the user already has for simctl) asks CoreLocation for the fix, writes it to its own data
// folder, and is removed from the device again after the read. No network, no stored data.
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runMobileDeviceCommand } from "@orvlet/shared/mobile-devices-node";

export const LOCATION_PROBE_BUNDLE_ID = "dev.orvlet.locationprobe";

const PROBE_SWIFT = `import Foundation
import CoreLocation

final class Probe: NSObject, CLLocationManagerDelegate {
  let manager = CLLocationManager()
  let path: String
  override init() {
    path = NSSearchPathForDirectoriesInDomains(.documentDirectory, .userDomainMask, true)[0] + "/location.json"
    super.init()
    manager.delegate = self
    manager.desiredAccuracy = kCLLocationAccuracyBest
  }
  func start() {
    try? FileManager.default.removeItem(atPath: path)
    manager.requestWhenInUseAuthorization()
    manager.startUpdatingLocation()
  }
  func locationManager(_ m: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
    guard let l = locations.last else { return }
    let body = "{\\"latitude\\":\\(l.coordinate.latitude),\\"longitude\\":\\(l.coordinate.longitude)}"
    try? body.write(toFile: path, atomically: true, encoding: .utf8)
  }
}
let probe = Probe()
probe.start()
RunLoop.main.run()
`;

const PROBE_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${LOCATION_PROBE_BUNDLE_ID}</string>
<key>CFBundleName</key><string>OrvletLocationProbe</string>
<key>CFBundleExecutable</key><string>probe</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>MinimumOSVersion</key><string>15.0</string>
<key>UIDeviceFamily</key><array><integer>1</integer><integer>2</integer></array>
<key>NSLocationWhenInUseUsageDescription</key><string>Orvlet reads the simulated location for the Tools drawer.</string>
</dict></plist>
`;

export interface SimulatorLocation {
  latitude: number;
  longitude: number;
}

export function parseProbeLocation(text: string): SimulatorLocation | null {
  try {
    const value = JSON.parse(text) as { latitude?: unknown; longitude?: unknown };
    return typeof value.latitude === "number" && typeof value.longitude === "number" && Number.isFinite(value.latitude) && Number.isFinite(value.longitude)
      ? { latitude: value.latitude, longitude: value.longitude }
      : null;
  } catch {
    return null;
  }
}

const STEP_TIMEOUT_MS = 20_000;
const BUILD_TIMEOUT_MS = 120_000;

async function run(command: string, args: string[], timeoutMs = STEP_TIMEOUT_MS): Promise<{ ok: boolean; out: string }> {
  const result = await runMobileDeviceCommand(command, args, { timeoutMs, maxStdoutBytes: 64 * 1024 });
  return { ok: result.exitCode === 0, out: result.stdout.toString("utf8").trim() };
}

/** Compiles the probe app once into `directory` (reused while it exists). */
async function buildProbe(directory: string): Promise<string> {
  const app = join(directory, "Probe.app");
  const done = await readFile(join(app, "probe"), "utf8").then(() => true, () => false);
  if (done) return app;
  await rm(directory, { recursive: true, force: true });
  await mkdir(app, { recursive: true });
  await writeFile(join(directory, "main.swift"), PROBE_SWIFT);
  await writeFile(join(app, "Info.plist"), PROBE_PLIST);
  const compiled = await run("/usr/bin/xcrun", ["-sdk", "iphonesimulator", "swiftc", "-target", "arm64-apple-ios15.0-simulator", "-O", join(directory, "main.swift"), "-o", join(app, "probe")], BUILD_TIMEOUT_MS);
  if (!compiled.ok) throw new Error("The location probe could not be compiled. Xcode with the iOS simulator SDK is required.");
  const signed = await run("/usr/bin/codesign", ["-s", "-", "--force", app]);
  if (!signed.ok) throw new Error("The location probe could not be signed.");
  return app;
}

/**
 * Installs the probe, lets CoreLocation report the device's current point, then removes the probe so the device is
 * left as it was. Returns null when the device reports no fix in time.
 */
export async function readSimulatorLocation(simctl: string, udid: string, directory: string): Promise<SimulatorLocation | null> {
  const app = await buildProbe(directory);
  try {
    if (!(await run(simctl, ["install", udid, app])).ok) throw new Error("The location probe could not be installed on the device.");
    await run(simctl, ["privacy", udid, "grant", "location", LOCATION_PROBE_BUNDLE_ID]);
    if (!(await run(simctl, ["launch", udid, LOCATION_PROBE_BUNDLE_ID])).ok) throw new Error("The location probe did not start on the device.");
    const container = (await run(simctl, ["get_app_container", udid, LOCATION_PROBE_BUNDLE_ID, "data"])).out;
    if (!container.startsWith("/")) throw new Error("The location probe's data folder was not found.");
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const found = parseProbeLocation(await readFile(join(container, "Documents", "location.json"), "utf8").catch(() => ""));
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return null;
  } finally {
    await run(simctl, ["terminate", udid, LOCATION_PROBE_BUNDLE_ID]);
    await run(simctl, ["uninstall", udid, LOCATION_PROBE_BUNDLE_ID]);
  }
}
