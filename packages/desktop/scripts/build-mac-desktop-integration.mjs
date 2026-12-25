#!/usr/bin/env node
import { access, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand } from "../../../scripts/spawn-command.mjs";

async function build() {
  if (process.platform !== "darwin") return;
  const desktop = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const output = join(desktop, "resources", "mac-desktop-integration");
  const nodeInclude = process.env.NODE_INCLUDE_DIR || resolve(dirname(process.execPath), "..", "include", "node");
  const addon = join(output, "orvlet-mac-notifications.node");
  const haptics = join(output, "orvlet-haptics");
  try {
    runCommand("xcrun", ["--find", "swiftc"], { stdio: "pipe" });
  } catch {
    await rm(addon, { force: true });
    await rm(haptics, { force: true });
    console.log("[mac-desktop-integration] skipped: no Swift toolchain");
    return;
  }
  await mkdir(output, { recursive: true });
  runCommand("xcrun", [
    "swiftc", "-O", "-target", "arm64-apple-macos27.0",
    join(desktop, "native/haptics/main.swift"), "-o", haptics,
  ], { stdio: "inherit" });
  try {
    await access(join(nodeInclude, "node_api.h"));
  } catch {
    await rm(addon, { force: true });
    console.log("[mac-desktop-integration] using Electron notifications: Node-API headers are unavailable");
    return;
  }
  const staging = await mkdtemp(join(tmpdir(), "orvlet-native-notifications-"));
  const swiftObject = join(staging, "Notifications.o");
  const nodeObject = join(staging, "NodeBridge.o");
  const source = join(desktop, "native/mac-notifications");
  const target = "arm64-apple-macos27.0";
  try {
    runCommand("xcrun", [
      "swiftc", "-O", "-target", target, "-parse-as-library", "-module-name", "OrvletMacNotifications",
      "-emit-object", "-emit-objc-header-path", join(staging, "OrvletMacNotifications-Swift.h"),
      join(source, "Notifications.swift"), "-o", swiftObject,
    ], { stdio: "inherit" });
    runCommand("xcrun", [
      "clang++", "-target", target, "-std=c++17", "-fobjc-arc", "-O2", "-Wall", "-Werror", "-c",
      "-I", nodeInclude, "-I", staging, join(source, "notifications.mm"), "-o", nodeObject,
    ], { stdio: "inherit" });
    runCommand("xcrun", [
      "swiftc", "-target", target, "-emit-library", swiftObject, nodeObject,
      "-Xlinker", "-install_name", "-Xlinker", "@rpath/orvlet-mac-notifications.node",
      "-Xlinker", "-undefined", "-Xlinker", "dynamic_lookup",
      "-lc++", "-framework", "Foundation", "-framework", "Security", "-framework", "UserNotifications",
      "-o", addon,
    ], { stdio: "inherit" });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

await build();
