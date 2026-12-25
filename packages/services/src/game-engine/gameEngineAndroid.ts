// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Android export of a generated game for the Android Emulator (specs/game-engine-mode.md, row 2849).
// The Host builds an APK with the Android SDK's own tools (aapt2, javac, d8, zipalign, apksigner; no Gradle and no
// download): a tiny Activity whose WebView loads the game's `dist` from the APK's assets. With `--self-test`
// (an intent extra) the Activity polls the game's status and logs it under the tag OrvletGame; the Host reads it back with
// `adb logcat`. The emulator is started and stopped by the Host unless one is already running.
import { execFile, execFileSync, spawn } from "node:child_process";
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export const ANDROID_PACKAGE_PREFIX = "local.orvlet.game";

export const GAME_ANDROID_ACTIVITY_JAVA = String.raw`// Orvlet generated game host: a self-contained Android app around the game's own build.
package PACKAGE_NAME;

import android.app.Activity;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.DisplayMetrics;
import android.util.Log;
import android.view.View;
import android.view.WindowManager;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

public class MainActivity extends Activity {
    private WebView web;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private int attempts = 0;
    private boolean selfTest = false;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        selfTest = getIntent().getBooleanExtra("selftest", false);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        web = new WebView(this);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(true);
        settings.setAllowFileAccessFromFileURLs(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        web.setWebViewClient(new WebViewClient() {
            @Override public void onPageFinished(WebView view, String url) {
                if (selfTest) poll();
            }
        });
        setContentView(web);
        web.loadUrl("file:///android_asset/game/index.html");
    }

    private void poll() {
        attempts += 1;
        web.evaluateJavascript("(function(){ return window.__orvletGame ? JSON.stringify(window.__orvletGame.status()) : null; })()", value -> {
            boolean ready = false;
            if (value != null && !"null".equals(value)) {
                int index = value.indexOf("frames");
                ready = index >= 0;
            }
            String frames = value == null ? "" : value;
            if (ready && !frames.contains("frames\\\":0,") && attempts > 4) {
                DisplayMetrics metrics = getResources().getDisplayMetrics();
                Log.i("OrvletGame", "SELFTEST " + frames + " screen=" + metrics.widthPixels + "x" + metrics.heightPixels);
                return;
            }
            if (attempts < 480) handler.postDelayed(this::poll, 250);
            else Log.i("OrvletGame", "SELFTEST-FAILED " + frames);
        });
    }
}
`;

export function androidManifest(packageName: string, label: string): string {
  const escaped = label.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/"/gu, "&quot;");
  return `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="${packageName}">
  <uses-sdk android:minSdkVersion="26" android:targetSdkVersion="35"/>
  <application android:label="${escaped}" android:hardwareAccelerated="true" android:usesCleartextTraffic="false">
    <activity android:name=".MainActivity" android:exported="true" android:configChanges="orientation|screenSize|keyboardHidden" android:theme="@android:style/Theme.Black.NoTitleBar.Fullscreen">
      <intent-filter>
        <action android:name="android.intent.action.MAIN"/>
        <category android:name="android.intent.category.LAUNCHER"/>
      </intent-filter>
    </activity>
  </application>
</manifest>
`;
}

export function androidSdkRoot(): string {
  return process.env.ANDROID_SDK_ROOT ?? process.env.ANDROID_HOME ?? join(homedir(), "Library/Android/sdk");
}

async function newest(directory: string): Promise<string> {
  const names = (await readdir(directory)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const last = names.at(-1);
  if (!last) throw new Error(`Nothing is installed in ${directory}.`);
  return join(directory, last);
}

export interface AndroidExportOptions {
  dist: string;
  /** `<project>/export/<slug>-Android`; the `.apk` is created inside it. */
  destination: string;
  appName: string;
  packageName: string;
}

/** Builds and signs the APK with the SDK's tools. The signing key is a throwaway debug key made for this build. */
export async function exportAndroidApk(options: AndroidExportOptions): Promise<{ path: string; bytes: number; packageName: string }> {
  const sdk = androidSdkRoot();
  const buildTools = await newest(join(sdk, "build-tools"));
  const platformDir = join(sdk, "platforms", "android-35");
  const androidJar = await stat(join(platformDir, "android.jar")).then(() => join(platformDir, "android.jar")).catch(async () => join(await newest(join(sdk, "platforms")), "android.jar"));
  const work = join(options.destination, "build");
  await rm(options.destination, { recursive: true, force: true });
  const packagePath = options.packageName.replace(/\./gu, "/");
  await mkdir(join(work, "src", packagePath), { recursive: true });
  await mkdir(join(work, "classes"), { recursive: true });
  await mkdir(join(work, "assets"), { recursive: true });
  await cp(options.dist, join(work, "assets", "game"), { recursive: true });
  await writeFile(join(work, "AndroidManifest.xml"), androidManifest(options.packageName, options.appName), "utf8");
  await writeFile(join(work, "src", packagePath, "MainActivity.java"), GAME_ANDROID_ACTIVITY_JAVA.replace("PACKAGE_NAME", options.packageName), "utf8");
  const unsigned = join(work, "unsigned.apk");
  await exec(join(buildTools, "aapt2"), ["link", "-o", unsigned, "-I", androidJar, "--manifest", join(work, "AndroidManifest.xml"), "-A", join(work, "assets"), "--min-sdk-version", "26", "--target-sdk-version", "35"], { timeout: 120_000 });
  await exec("javac", ["-source", "8", "-target", "8", "-classpath", androidJar, "-d", join(work, "classes"), join(work, "src", packagePath, "MainActivity.java")], { timeout: 120_000 });
  const classFiles: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.name.endsWith(".class")) classFiles.push(path);
    }
  };
  await walk(join(work, "classes"));
  await exec(join(buildTools, "d8"), ["--lib", androidJar, "--min-api", "26", "--output", work, ...classFiles], { timeout: 120_000 });
  // Put classes.dex into the APK next to the resources, then align and sign.
  await exec("zip", ["-q", "-j", unsigned, join(work, "classes.dex")], { timeout: 60_000 });
  const aligned = join(work, "aligned.apk");
  await exec(join(buildTools, "zipalign"), ["-f", "4", unsigned, aligned], { timeout: 60_000 });
  const keystore = join(work, "debug.keystore");
  await exec("keytool", ["-genkeypair", "-keystore", keystore, "-storepass", "orvletdebug", "-keypass", "orvletdebug", "-alias", "orvlet", "-keyalg", "RSA", "-keysize", "2048", "-validity", "3650", "-dname", "CN=Orvlet generated game debug"], { timeout: 60_000 });
  const apkPath = join(options.destination, `${options.appName.replace(/[^A-Za-z0-9_.-]/gu, "") || "game"}.apk`);
  await exec(join(buildTools, "apksigner"), ["sign", "--ks", keystore, "--ks-pass", "pass:orvletdebug", "--key-pass", "pass:orvletdebug", "--out", apkPath, aligned], { timeout: 120_000 });
  await exec(join(buildTools, "apksigner"), ["verify", apkPath], { timeout: 60_000 });
  return { path: apkPath, bytes: (await stat(apkPath)).size, packageName: options.packageName };
}

/** Creates the Host's own AVD from the installed arm64 system image when it does not exist (never touches another AVD). */
export async function ensureAndroidAvd(name: string): Promise<boolean> {
  const sdk = androidSdkRoot();
  const listed = (await exec(join(sdk, "emulator", "emulator"), ["-list-avds"], { timeout: 60_000 })).stdout.split("\n").map((line) => line.trim());
  if (listed.includes(name)) return false;
  const images = join(sdk, "system-images");
  const apis = await readdir(images);
  const api = apis.sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).at(-1);
  if (!api) throw new Error("No Android system image is installed (sdkmanager \"system-images;android-35;google_apis;arm64-v8a\").");
  const tags = await readdir(join(images, api));
  const tag = tags.includes("google_apis") ? "google_apis" : tags[0];
  if (!tag) throw new Error(`The ${api} system image folder is empty.`);
  const manager = join(sdk, "cmdline-tools", "latest", "bin", "avdmanager");
  await new Promise<void>((resolve, reject) => {
    const child = spawn(manager, ["create", "avd", "-n", name, "-k", `system-images;${api};${tag};arm64-v8a`, "-d", "pixel_6", "--force"], { stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => (output += String(chunk)));
    child.stderr.on("data", (chunk) => (output += String(chunk)));
    child.stdin.end("no\n");
    child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`avdmanager failed: ${output.slice(-400)}`))));
    child.once("error", reject);
  });
  return true;
}

async function deleteAndroidAvd(name: string): Promise<void> {
  const manager = join(androidSdkRoot(), "cmdline-tools", "latest", "bin", "avdmanager");
  await exec(manager, ["delete", "avd", "-n", name], { timeout: 60_000 }).catch(() => undefined);
}

export interface AndroidRun {
  avd: string;
  frames: number;
  renderer: string;
  fps: number;
  screen: string;
  status: Record<string, unknown>;
  screenshot: string | null;
}

/**
 * Boots the named AVD headless (unless a device is already attached), installs the APK, launches it with the self-test
 * extra, reads the status the game logged and takes a screenshot. An emulator the Host started is stopped again.
 */
export async function runAndroidEmulatorSelfTest(input: { apkPath: string; packageName: string; avd: string; outDir: string; timeoutMs?: number }): Promise<AndroidRun> {
  const sdk = androidSdkRoot();
  const adb = join(sdk, "platform-tools", "adb");
  const run = async (...args: string[]): Promise<string> => (await exec(adb, args, { timeout: 120_000, maxBuffer: 16_000_000 })).stdout;
  if (!input.avd.toLowerCase().startsWith("orvlet")) throw new Error("Emulator proofs use a dedicated AVD whose name starts with orvlet.");
  let emulator: ReturnType<typeof spawn> | null = null;
  let createdAvd = false;
  const stopEmulator = (): void => {
    try {
      execFileSync(adb, ["emu", "kill"], { timeout: 30_000, stdio: "ignore" });
    } catch {}
    try {
      emulator?.kill("SIGTERM");
    } catch {}
  };
  process.once("exit", stopEmulator);
  const attached = (await run("devices")).split("\n").some((line) => /^emulator-\d+\s+device$/u.test(line.trim()));
  try {
    if (!attached) {
      createdAvd = await ensureAndroidAvd(input.avd);
      emulator = spawn(join(sdk, "emulator", "emulator"), ["-avd", input.avd, "-no-window", "-no-audio", "-no-boot-anim", "-no-snapshot", "-gpu", "swiftshader_indirect"], { stdio: "ignore", detached: false });
      await run("wait-for-device");
      const deadline = Date.now() + 300_000;
      while (Date.now() < deadline) {
        if ((await run("shell", "getprop", "sys.boot_completed").catch(() => "")).trim() === "1") break;
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
    }
    await run("install", "-r", input.apkPath);
    await run("logcat", "-c");
    await run("shell", "am", "start", "-n", `${input.packageName}/.MainActivity`, "--ez", "selftest", "true");
    const deadline = Date.now() + (input.timeoutMs ?? 180_000);
    let line = "";
    while (Date.now() < deadline) {
      const log = await run("logcat", "-d", "-s", "OrvletGame:I");
      line = log.split("\n").filter((entry) => entry.includes("SELFTEST")).at(-1) ?? "";
      if (line) break;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    if (!line || line.includes("SELFTEST-FAILED")) throw new Error(`The Android app did not report a running game: ${line || "no log line"}`);
    const match = /SELFTEST (".*") screen=(\d+x\d+)/u.exec(line);
    if (!match?.[1]) throw new Error(`Unreadable self-test line: ${line.slice(0, 300)}`);
    const status = JSON.parse(JSON.parse(match[1]) as string) as Record<string, unknown>;
    if (typeof status.frames !== "number" || status.frames <= 0) throw new Error(`The Android app started but the game did not advance: ${JSON.stringify(status).slice(0, 400)}`);
    await mkdir(input.outDir, { recursive: true });
    const screenshot = join(input.outDir, "android-emulator.png");
    const png = await exec(adb, ["exec-out", "screencap", "-p"], { encoding: "buffer", maxBuffer: 32_000_000 }).then((result) => result.stdout as unknown as Buffer).catch(() => null);
    if (png) await writeFile(screenshot, png);
    await writeFile(join(input.outDir, "android-self-test.json"), JSON.stringify({ ...status, platform: "android-emulator", avd: input.avd, screen: match[2], logLine: line.trim() }, null, 2), "utf8");
    return { avd: input.avd, frames: Number(status.frames), renderer: typeof status.renderer === "string" ? status.renderer : "unknown", fps: typeof status.fps === "number" ? status.fps : 0, screen: match[2] ?? "", status, screenshot: png ? screenshot : null };
  } finally {
    process.removeListener("exit", stopEmulator);
    if (emulator) stopEmulator();
    if (createdAvd) await deleteAndroidAvd(input.avd);
  }
}

export async function readAndroidApkSize(path: string): Promise<number> {
  return (await readFile(path)).length;
}
