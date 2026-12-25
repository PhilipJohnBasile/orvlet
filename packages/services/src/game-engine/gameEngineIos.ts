// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Native iPhone/iPad export of a generated game for the iOS Simulator (specs/game-engine-mode.md, row 2849).
// The Host compiles a tiny UIKit + WKWebView host with the local Swift toolchain and the iphonesimulator SDK, copies
// the built game into the bundle, signs it ad-hoc, installs it into a simulator device and launches it with
// `--self-test`; the app writes the live game status into its own Documents folder and the Host reads it back, so
// "the app runs on the simulator" is the app's own report.
import { execFile, execFileSync } from "node:child_process";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export const GAME_IOS_HOST_SWIFT = String.raw`// Orvlet generated game host: a self-contained iOS app around the game's own build.
import UIKit
import WebKit

final class GameController: UIViewController, WKNavigationDelegate {
    var webView: WKWebView!
    var selfTest = false
    var attempts = 0

    override func viewDidLoad() {
        super.viewDidLoad()
        selfTest = CommandLine.arguments.contains("--self-test")
        webView = WKWebView(frame: view.bounds, configuration: WKWebViewConfiguration())
        webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        webView.navigationDelegate = self
        webView.scrollView.isScrollEnabled = false
        view.addSubview(webView)
        guard let resource = Bundle.main.resourceURL else { return }
        let game = resource.appendingPathComponent("game")
        webView.loadFileURL(game.appendingPathComponent("index.html"), allowingReadAccessTo: game)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if selfTest { poll() }
    }

    func poll() {
        attempts += 1
        webView.evaluateJavaScript("window.__orvletGame ? window.__orvletGame.status() : null") { result, error in
            let status = result as? [String: Any]
            let frames = status?["frames"] as? Int ?? 0
            if frames < 30 && self.attempts < 240 && error == nil {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { self.poll() }
                return
            }
            self.finish(status)
        }
    }

    func finish(_ status: [String: Any]?) {
        var payload: [String: Any] = status ?? ["error": "the game did not answer"]
        payload["platform"] = "ios-simulator"
        payload["device"] = UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"
        payload["screen"] = [Int(UIScreen.main.bounds.width), Int(UIScreen.main.bounds.height)]
        let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        if let data = try? JSONSerialization.data(withJSONObject: payload, options: [.prettyPrinted]) {
            try? data.write(to: documents.appendingPathComponent("self-test.json"))
        }
    }
}

final class GameDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        let window = UIWindow(frame: UIScreen.main.bounds)
        window.rootViewController = GameController()
        window.makeKeyAndVisible()
        self.window = window
        return true
    }
}

UIApplicationMain(CommandLine.argc, CommandLine.unsafeArgv, nil, NSStringFromClass(GameDelegate.self))
`;

function xmlEscape(value: string): string {
  return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
}

/** The bundle's Info.plist: iPhone and iPad families, landscape and portrait, no launch storyboard. */
export function iosInfoPlist(name: string, bundleId: string): string {
  const escaped = xmlEscape(name);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleDisplayName</key><string>${escaped}</string>
  <key>CFBundleExecutable</key><string>GameHost</string>
  <key>CFBundleIdentifier</key><string>${xmlEscape(bundleId)}</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>${escaped}</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>MinimumOSVersion</key><string>17.0</string>
  <key>UIDeviceFamily</key><array><integer>1</integer><integer>2</integer></array>
  <key>UILaunchScreen</key><dict/>
  <key>UIRequiresFullScreen</key><true/>
  <key>UIStatusBarHidden</key><true/>
  <key>UISupportedInterfaceOrientations</key><array><string>UIInterfaceOrientationLandscapeLeft</string><string>UIInterfaceOrientationLandscapeRight</string><string>UIInterfaceOrientationPortrait</string></array>
</dict>
</plist>
`;
}

export interface IosExportOptions {
  dist: string;
  /** `<project>/export/<slug>-iOS`; the `.app` is created inside it. */
  destination: string;
  appName: string;
  identifier: string;
}

/** Compiles the iOS Simulator host, assembles the `.app`, signs it ad-hoc and verifies the signature. */
export async function exportIosSimulatorApp(options: IosExportOptions): Promise<{ path: string; signed: boolean }> {
  const appPath = join(options.destination, `${options.appName}.app`);
  await rm(appPath, { recursive: true, force: true });
  await mkdir(appPath, { recursive: true });
  await cp(options.dist, join(appPath, "game"), { recursive: true });
  await writeFile(join(appPath, "Info.plist"), iosInfoPlist(options.appName, options.identifier), "utf8");
  const source = join(options.destination, "GameHost.swift");
  await writeFile(source, GAME_IOS_HOST_SWIFT, "utf8");
  const sdk = (await exec("/usr/bin/xcrun", ["--sdk", "iphonesimulator", "--show-sdk-path"], { timeout: 30_000 })).stdout.trim();
  await exec(
    "/usr/bin/xcrun",
    ["--sdk", "iphonesimulator", "swiftc", "-O", "-sdk", sdk, "-target", "arm64-apple-ios17.0-simulator", "-framework", "UIKit", "-framework", "WebKit", source, "-o", join(appPath, "GameHost")],
    { timeout: 240_000 },
  );
  await exec("/usr/bin/codesign", ["--force", "--sign", "-", appPath], { timeout: 120_000 });
  await exec("/usr/bin/codesign", ["--verify", "--strict", appPath], { timeout: 60_000 });
  return { path: appPath, signed: true };
}

export interface IosSimulatorRun {
  device: string;
  udid: string;
  frames: number;
  renderer: string;
  fps: number;
  status: Record<string, unknown>;
  screenshot: string | null;
}

/**
 * Installs the exported app into the named simulator device, launches it with `--self-test`, reads the status the game
 * wrote into its Documents folder and takes a screenshot. The device is shut down again when this call booted it.
 */
export async function runIosSimulatorSelfTest(input: {
  appPath: string;
  identifier: string;
  deviceName: string;
  outDir: string;
  timeoutMs?: number;
  /** File stem of the evidence written to `outDir` (`<label>-self-test.json`, `<label>-simulator.png`). */
  label?: string;
  /** When no device has the name, create one of this OS family (the simulator runtime must be installed). */
  createFamily?: "tvOS" | "iOS";
}): Promise<IosSimulatorRun> {
  const simctl = async (...args: string[]): Promise<string> => (await exec("/usr/bin/xcrun", ["simctl", ...args], { timeout: 120_000, maxBuffer: 8_000_000 })).stdout;
  const devices = JSON.parse(await simctl("list", "devices", "available", "--json")) as { devices: Record<string, Array<{ name: string; udid: string; state: string }>> };
  if (!input.deviceName.toLowerCase().startsWith("orvlet")) throw new Error("Simulator proofs use a dedicated device whose name starts with orvlet; the default devices are never booted.");
  let found = Object.values(devices.devices).flat().find((device) => device.name === input.deviceName);
  let createdHere = false;
  if (!found && input.createFamily) {
    const runtimes = JSON.parse(await simctl("list", "runtimes", "available", "--json")) as { runtimes: Array<{ identifier: string; name: string; supportedDeviceTypes?: Array<{ identifier: string; name: string }> }> };
    const runtime = runtimes.runtimes.filter((candidate) => candidate.name.startsWith(input.createFamily!)).at(-1);
    // Only a device type the runtime supports can be created (a newer type is refused with "Incompatible device").
    const type = runtime?.supportedDeviceTypes?.find((candidate) => (input.createFamily === "tvOS" ? candidate.name.startsWith("Apple TV") : candidate.name.startsWith("iPhone")));
    if (!runtime || !type) throw new Error(`No ${input.createFamily} simulator runtime or supported device type is installed.`);
    const udid = (await simctl("create", input.deviceName, type.identifier, runtime.identifier)).trim();
    found = { name: input.deviceName, udid, state: "Shutdown" };
    createdHere = true;
  }
  if (!found) throw new Error(`No available simulator device named "${input.deviceName}".`);
  const wasBooted = found.state === "Booted";
  const udid = found.udid;
  // A crash or kill must not leave the simulator booted: shut down (and remove a device made here) on every exit path.
  const cleanup = (): void => {
    try {
      if (!wasBooted) execFileSync("/usr/bin/xcrun", ["simctl", "shutdown", udid], { timeout: 60_000, stdio: "ignore" });
    } catch {}
    try {
      if (createdHere) execFileSync("/usr/bin/xcrun", ["simctl", "delete", udid], { timeout: 60_000, stdio: "ignore" });
    } catch {}
  };
  process.once("exit", cleanup);
  process.once("SIGTERM", () => { cleanup(); process.exit(143); });
  if (!wasBooted) await simctl("boot", found.udid);
  try {
    await simctl("bootstatus", found.udid, "-b");
    await simctl("install", found.udid, input.appPath);
    await simctl("terminate", found.udid, input.identifier).catch(() => "");
    await simctl("launch", found.udid, input.identifier, "--self-test");
    const container = (await simctl("get_app_container", found.udid, input.identifier, "data")).trim();
    // tvOS apps cannot write Documents; the tvOS host writes to Library/Caches instead.
    const resultPaths = [join(container, "Documents", "self-test.json"), join(container, "Library", "Caches", "self-test.json")];
    const deadline = Date.now() + (input.timeoutMs ?? 120_000);
    let raw: string | null = null;
    while (Date.now() < deadline) {
      for (const candidate of resultPaths) {
        raw = await readFile(candidate, "utf8").catch(() => null);
        if (raw) break;
      }
      if (raw) break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    if (!raw) {
      // Say what the app did: its own log lines and any crash, so a failed run explains itself.
      const log = await simctl("spawn", found.udid, "log", "show", "--style", "compact", "--last", "3m", "--predicate", 'process == "GameHost" OR (eventMessage CONTAINS "GameHost" AND messageType >= 16)').catch((error: unknown) => String(error));
      throw new Error(`The app did not write its self-test result. App log: ${log.split("\n").slice(-30).join(" | ").slice(0, 2500)}`);
    }
    const status = JSON.parse(raw) as Record<string, unknown>;
    if (typeof status.frames !== "number" || status.frames <= 0) throw new Error(`The iOS app started but the game did not advance: ${JSON.stringify(status).slice(0, 600)}`);
    await mkdir(input.outDir, { recursive: true });
    const label = input.label ?? "ios";
    const screenshot = join(input.outDir, `${label}-simulator.png`);
    await simctl("io", found.udid, "screenshot", screenshot).catch(() => "");
    await writeFile(join(input.outDir, `${label}-self-test.json`), raw, "utf8");
    return {
      device: input.deviceName,
      udid: found.udid,
      frames: Number(status.frames),
      renderer: typeof status.renderer === "string" ? status.renderer : "unknown",
      fps: typeof status.fps === "number" ? status.fps : 0,
      status,
      screenshot,
    };
  } finally {
    process.removeListener("exit", cleanup);
    cleanup();
  }
}
