// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Apple TV export of a generated game for the tvOS Simulator (specs/game-engine-mode.md, row 2849).
// tvOS has no WebKit, so this host does not wrap the web build. It runs the game's own portable core
// (`dist/core.mjs`) in JavaScriptCore, steps it at a fixed 60 Hz with a controller-style input script (hold right, jump
// on a timer) and draws every frame's sprites with CoreGraphics at TV distance. The same `createState/step/frameSprites`
// that the web and macOS builds run decide what is drawn, so the simulation and its digest are the same engine.
import { execFile } from "node:child_process";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

/**
 * Turns the bundled ES module into a classic script that leaves its exports on `globalThis.__core`.
 * JavaScriptCore evaluates scripts, not modules, and the core has no imports.
 */
export function coreModuleToScript(source: string): string {
  const names: string[] = [];
  let body = source.replace(/^export\s*\{([^}]*)\};?\s*$/gmu, (_match, list: string) => {
    for (const part of list.split(",")) {
      const [local, exported] = part.trim().split(/\s+as\s+/u);
      if (local) names.push(exported && exported !== local ? `${exported}: ${local}` : local);
    }
    return "";
  });
  body = body.replace(/^export\s+(?:default\s+)?(?=(?:async\s+)?(?:function|class|const|let|var)\b)/gmu, "");
  for (const found of source.matchAll(/^export\s+(?:async\s+)?(?:function\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)/gmu)) {
    if (found[1]) names.push(found[1]);
  }
  return `${body}\nglobalThis.__core = { ${names.join(", ")} };\n`;
}

export const GAME_TVOS_HOST_SWIFT = String.raw`// Orvlet generated game host: a self-contained tvOS app that runs the game's own portable core in JavaScriptCore.
import UIKit
import JavaScriptCore

final class FrameView: UIView {
    var sprites: [[String: Any]] = []
    var world = CGSize(width: 320, height: 180)

    static func color(_ hex: String) -> UIColor {
        var text = hex.trimmingCharacters(in: CharacterSet(charactersIn: "#"))
        if text.count == 3 { text = text.map { "\($0)\($0)" }.joined() }
        guard text.count == 6, let value = UInt32(text, radix: 16) else { return .magenta }
        return UIColor(red: CGFloat((value >> 16) & 255) / 255, green: CGFloat((value >> 8) & 255) / 255, blue: CGFloat(value & 255) / 255, alpha: 1)
    }

    override func draw(_ rect: CGRect) {
        guard let context = UIGraphicsGetCurrentContext() else { return }
        context.setFillColor(UIColor.black.cgColor)
        context.fill(bounds)
        let scale = min(bounds.width / world.width, bounds.height / world.height)
        let origin = CGPoint(x: (bounds.width - world.width * scale) / 2, y: (bounds.height - world.height * scale) / 2)
        for sprite in sprites {
            let x = (sprite["x"] as? Double) ?? 0, y = (sprite["y"] as? Double) ?? 0
            let w = (sprite["w"] as? Double) ?? 0, h = (sprite["h"] as? Double) ?? 0
            context.setFillColor(FrameView.color((sprite["color"] as? String) ?? "#ff00ff").cgColor)
            context.fill(CGRect(x: origin.x + x * scale, y: origin.y + y * scale, width: w * scale, height: h * scale))
        }
    }
}

final class GameController: UIViewController {
    let js = JSContext()!
    let frameView = FrameView()
    var state: JSValue!
    var core: JSValue!
    var frames = 0
    var started = CACurrentMediaTime()
    var link: CADisplayLink?
    let selfTest = CommandLine.arguments.contains("--self-test")

    override func viewDidLoad() {
        super.viewDidLoad()
        frameView.frame = view.bounds
        frameView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        frameView.backgroundColor = .black
        view.addSubview(frameView)
        js.exceptionHandler = { _, exception in NSLog("core error: %@", exception?.toString() ?? "?") }
        guard let url = Bundle.main.url(forResource: "core", withExtension: "js", subdirectory: "game"),
              let source = try? String(contentsOf: url, encoding: .utf8) else { finish(["error": "core.js missing"]); return }
        js.evaluateScript(source)
        core = js.objectForKeyedSubscript("__core")
        guard let create = core.objectForKeyedSubscript("createState"), !create.isUndefined else { finish(["error": "core has no createState"]); return }
        state = create.call(withArguments: [1])
        if let world = core.objectForKeyedSubscript("WORLD"), !world.isUndefined {
            frameView.world = CGSize(width: world.objectForKeyedSubscript("width").toDouble(), height: world.objectForKeyedSubscript("height").toDouble())
        }
        link = CADisplayLink(target: self, selector: #selector(tick))
        link?.preferredFramesPerSecond = 60
        link?.add(to: .main, forMode: .common)
    }

    @objc func tick() {
        frames += 1
        let input: [String: Bool] = ["left": false, "right": true, "jump": (frames % 45) < 8, "start": false]
        state = core.objectForKeyedSubscript("step").call(withArguments: [state as Any, input])
        if let list = core.objectForKeyedSubscript("frameSprites").call(withArguments: [state as Any])?.toArray() as? [[String: Any]] {
            frameView.sprites = list
            frameView.setNeedsDisplay()
        }
        if selfTest && frames >= 180 { finish(nil) }
    }

    func finish(_ failure: [String: Any]?) {
        link?.invalidate()
        var payload: [String: Any] = failure ?? [:]
        if failure == nil {
            let elapsed = max(CACurrentMediaTime() - started, 0.001)
            payload["frames"] = frames
            payload["fps"] = (Double(frames) / elapsed * 10).rounded() / 10
            payload["renderer"] = "JavaScriptCore + CoreGraphics (tvOS has no WebKit)"
            payload["digest"] = core.objectForKeyedSubscript("digest").call(withArguments: [state as Any])?.toDouble() ?? 0
            payload["score"] = state.objectForKeyedSubscript("score").toDouble()
            payload["spritesDrawn"] = frameView.sprites.count
        }
        payload["platform"] = "tvos-simulator"
        payload["device"] = "Apple TV"
        payload["screen"] = [Int(UIScreen.main.bounds.width), Int(UIScreen.main.bounds.height)]
        
        // tvOS apps cannot write Documents; the Host reads the result from Library/Caches.
        let documents = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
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

/** The tvOS bundle's Info.plist: Apple TV family only, controller-first, no launch storyboard. */
export function tvosInfoPlist(name: string, bundleId: string): string {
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
  <key>UIDeviceFamily</key><array><integer>3</integer></array>
  <key>UIRequiredDeviceCapabilities</key><array><string>arm64</string></array>
</dict>
</plist>
`;
}

export interface TvosExportOptions {
  dist: string;
  /** `<project>/export/<slug>-tvOS`; the `.app` is created inside it. */
  destination: string;
  appName: string;
  identifier: string;
}

/** Compiles the tvOS Simulator host, adds the game's core as a script, signs ad-hoc and verifies. */
export async function exportTvosSimulatorApp(options: TvosExportOptions): Promise<{ path: string; signed: boolean }> {
  const appPath = join(options.destination, `${options.appName}.app`);
  await rm(appPath, { recursive: true, force: true });
  await mkdir(join(appPath, "game"), { recursive: true });
  await cp(options.dist, join(appPath, "game"), { recursive: true });
  const core = await readFile(join(options.dist, "core.mjs"), "utf8");
  await writeFile(join(appPath, "game", "core.js"), coreModuleToScript(core), "utf8");
  await writeFile(join(appPath, "Info.plist"), tvosInfoPlist(options.appName, options.identifier), "utf8");
  const source = join(options.destination, "GameHost.swift");
  await writeFile(source, GAME_TVOS_HOST_SWIFT, "utf8");
  const sdk = (await exec("/usr/bin/xcrun", ["--sdk", "appletvsimulator", "--show-sdk-path"], { timeout: 30_000 })).stdout.trim();
  await exec(
    "/usr/bin/xcrun",
    ["--sdk", "appletvsimulator", "swiftc", "-O", "-sdk", sdk, "-target", "arm64-apple-tvos17.0-simulator", "-framework", "UIKit", "-framework", "JavaScriptCore", source, "-o", join(appPath, "GameHost")],
    { timeout: 240_000 },
  );
  await exec("/usr/bin/codesign", ["--force", "--sign", "-", appPath], { timeout: 120_000 });
  await exec("/usr/bin/codesign", ["--verify", "--strict", appPath], { timeout: 60_000 });
  return { path: appPath, signed: true };
}
