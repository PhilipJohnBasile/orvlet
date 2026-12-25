// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Standalone macOS export for a generated game (specs/game-engine-mode.md, rows 2847, 2849, 2885,
// 2886). The Host compiles a tiny Swift + WKWebView host with the local Swift toolchain, copies the
// built game and its assets into the bundle, signs it ad-hoc (never with an Orvlet identity), and
// proves it by launching the exported app itself with --self-test.
import { execFile, spawn } from "node:child_process";
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { GameProject } from "@orvlet/shared/game-engine-mode";
import { slugify } from "./gameEngineStore.js";

const exec = promisify(execFile);

export const GAME_NATIVE_HOST_SWIFT = String.raw`// Orvlet generated game host: a self-contained macOS app around the game's own build.
// The game source and assets are the user's files; this host only provides the window and WebKit.
import Cocoa
import WebKit

final class GameHost: NSObject, NSApplicationDelegate, WKNavigationDelegate {
    var window: NSWindow!
    var webView: WKWebView!
    var selfTestPath: String?
    var captureDir: String?
    var attempts = 0
    var snapshots = 0

    func applicationDidFinishLaunching(_ notification: Notification) {
        let arguments = CommandLine.arguments
        if let index = arguments.firstIndex(of: "--self-test"), index + 1 < arguments.count {
            selfTestPath = arguments[index + 1]
        }
        if let index = arguments.firstIndex(of: "--capture"), index + 1 < arguments.count {
            captureDir = arguments[index + 1]
        }
        let frame = NSRect(x: 0, y: 0, width: 1280, height: 720)
        window = NSWindow(contentRect: frame, styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? "Game"
        let configuration = WKWebViewConfiguration()
        webView = WKWebView(frame: frame, configuration: configuration)
        webView.navigationDelegate = self
        window.contentView = webView
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        guard let resource = Bundle.main.resourceURL else { finish(nil); return }
        let page = resource.appendingPathComponent("game/index.html")
        webView.loadFileURL(page, allowingReadAccessTo: resource.appendingPathComponent("game"))
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if selfTestPath != nil { poll() }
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
            if self.captureDir != nil && self.snapshots < 3 {
                self.capture()
                return
            }
            self.finish(status)
        }
    }

    func capture() {
        guard let directory = captureDir else { finish(nil); return }
        let configuration = WKSnapshotConfiguration()
        configuration.rect = webView.bounds
        webView.takeSnapshot(with: configuration) { image, error in
            if let image = image, let tiff = image.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff), let png = rep.representation(using: .png, properties: [:]) {
                let path = URL(fileURLWithPath: directory).appendingPathComponent("gameplay-\(self.snapshots + 1).png")
                try? png.write(to: path)
            }
            self.snapshots += 1
            if self.snapshots < 3 {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { self.capture() }
            } else {
                self.poll()
            }
        }
    }

    func finish(_ status: [String: Any]?) {
        if let path = selfTestPath {
            let payload: [String: Any] = status ?? ["error": "the game did not answer"]
            if let data = try? JSONSerialization.data(withJSONObject: payload, options: [.prettyPrinted]) {
                try? data.write(to: URL(fileURLWithPath: path))
            }
        }
        NSApp.terminate(nil)
    }
}

let app = NSApplication.shared
let host = GameHost()
app.delegate = host
app.setActivationPolicy(.regular)
app.run()
`;

export interface NativeExport {
  path: string;
  bytes: number;
  signed: boolean;
  selfTest: { frames: number; renderer: string; fps: number; path: string };
}

async function directoryBytes(root: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) total += await directoryBytes(path);
    else if (entry.isFile()) total += (await stat(path)).size;
  }
  return total;
}

function plist(name: string, bundleId: string): string {
  const escaped = name.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleDisplayName</key><string>${escaped}</string>
  <key>CFBundleExecutable</key><string>${escaped}</string>
  <key>CFBundleIdentifier</key><string>${bundleId}</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>${escaped}</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.games</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
</dict>
</plist>
`;
}

export interface NativeExportOptions {
  /** The project's `dist` folder. */
  dist: string;
  /** `<project>/export/<slug>-macOS`; the `.app` is created inside it. */
  destination: string;
  appName: string;
  identifier: string;
  /** Compile with the local Swift toolchain; false reuses an existing binary (tests). */
  compile?: boolean;
}

/** Builds the standalone `.app`, signs it ad-hoc and verifies the signature. */
export async function exportNativeApp(options: NativeExportOptions): Promise<{ path: string; bytes: number; signed: boolean }> {
  const appPath = join(options.destination, `${options.appName}.app`);
  await rm(appPath, { recursive: true, force: true });
  const contents = join(appPath, "Contents");
  const macos = join(contents, "MacOS");
  const resources = join(contents, "Resources");
  await mkdir(macos, { recursive: true });
  await mkdir(resources, { recursive: true });
  await cp(options.dist, join(resources, "game"), { recursive: true });
  await writeFile(join(contents, "Info.plist"), plist(options.appName, options.identifier), "utf8");
  const source = join(options.destination, "GameHost.swift");
  await writeFile(source, GAME_NATIVE_HOST_SWIFT, "utf8");
  if (options.compile !== false) {
    await exec("/usr/bin/swiftc", ["-O", "-framework", "Cocoa", "-framework", "WebKit", source, "-o", join(macos, options.appName)], { timeout: 180_000 });
  } else {
    await cp(source, join(macos, options.appName));
  }
  await exec("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", appPath], { timeout: 120_000 });
  await exec("/usr/bin/codesign", ["--verify", "--strict", appPath], { timeout: 60_000 });
  return { path: appPath, bytes: await directoryBytes(appPath), signed: true };
}

export interface SelfTestResult {
  frames: number;
  renderer: string;
  fps: number;
  status: Record<string, unknown>;
}

/** Launches the exported app's own executable and reads the in-game status it writes back. */
export async function runNativeSelfTest(appPath: string, outDir: string, capture?: boolean, timeoutMs = 90_000): Promise<{ result: SelfTestResult; path: string; captures: string[] }> {
  const name = appPath.split("/").at(-1)?.replace(/\.app$/u, "") ?? "Game";
  const executable = join(appPath, "Contents/MacOS", name);
  const testPath = join(outDir, "native-self-test.json");
  await mkdir(outDir, { recursive: true });
  const captureDir = capture ? join(outDir, "native-captures") : null;
  if (captureDir) {
    await rm(captureDir, { recursive: true, force: true });
    await mkdir(captureDir, { recursive: true });
  }
  const args = ["--self-test", testPath, ...(captureDir ? ["--capture", captureDir] : [])];
  const child = spawn(executable, args, { stdio: ["ignore", "pipe", "pipe"] });
  const logs: string[] = [];
  child.stdout.on("data", (chunk) => logs.push(String(chunk)));
  child.stderr.on("data", (chunk) => logs.push(String(chunk)));
  const finished = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  const timer = setTimeout(() => {
    try { child.kill("SIGKILL"); } catch {}
  }, timeoutMs);
  await finished;
  clearTimeout(timer);
  const raw = await readFile(testPath, "utf8").catch(() => null);
  if (!raw) throw new Error(`The exported app did not write its self-test result. Output: ${logs.join("").slice(-800)}`);
  const status = JSON.parse(raw) as Record<string, unknown>;
  if (typeof status.frames !== "number" || status.frames <= 0) throw new Error(`The exported app started but the game did not advance: ${JSON.stringify(status).slice(0, 600)}`);
  const captures = captureDir ? (await readdir(captureDir).catch(() => [])).filter((file) => file.endsWith(".png")).map((file) => join(captureDir, file)) : [];
  return {
    path: testPath,
    captures,
    result: {
      frames: Number(status.frames),
      renderer: typeof status.renderer === "string" ? status.renderer : "unknown",
      fps: typeof status.fps === "number" ? status.fps : 0,
      status,
    },
  };
}

/** The export path a project uses, relative to its own folder. */
export function nativeExportDestination(root: string, project: GameProject): { destination: string; appName: string; identifier: string } {
  const slug = slugify(project.name);
  return {
    destination: join(root, "export", `${slug}-macOS`),
    appName: project.name.replace(/[^A-Za-z0-9 _.-]/gu, "").slice(0, 60) || "Game",
    identifier: `local.orvlet.game.${project.id}`,
  };
}
