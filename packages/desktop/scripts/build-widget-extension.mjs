#!/usr/bin/env node
// Builds the Orvlet WidgetKit extension (specs/macos-widgets.md) into a standalone .appex in an
// output folder (widget-extension-packaging.mjs does the compile and Info.plist checks), and with
// --sign-adhoc signs it ad hoc with the sandbox and app-group entitlements. It never embeds the
// extension into an app (packaging's afterSign step does that), never touches /Applications and
// never registers anything with the system.
//
//   node packages/desktop/scripts/build-widget-extension.mjs --out <folder> --bundle-id <host id>.widgets \
//     --app-group <TEAMID.group> [--version 1.2.3] [--build 45] [--sign-adhoc]
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { buildWidgetExtension, widgetExtensionEntitlements } from "./widget-extension-packaging.mjs";

const run = promisify(execFile);

function argument(name, fallback) {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : process.argv[index + 1];
}

const out = argument("--out");
const bundleId = argument("--bundle-id");
const appGroup = argument("--app-group");
const signAdhoc = process.argv.includes("--sign-adhoc");
if (!out || !bundleId || !appGroup) {
  console.error("usage: build-widget-extension.mjs --out <folder> --bundle-id <id> --app-group <group> [--sign-adhoc]");
  process.exit(2);
}

const built = await buildWidgetExtension({
  out,
  bundleId,
  appGroup,
  version: argument("--version", "1.0.0"),
  build: argument("--build", "1"),
});
const result = { ...built, signed: false };
if (signAdhoc) {
  const entitlements = join(resolve(out), "OrvletWidgets.entitlements");
  await writeFile(entitlements, await widgetExtensionEntitlements(appGroup));
  await run("codesign", ["--force", "--sign", "-", "--entitlements", entitlements, "--options", "runtime", built.appex]);
  await run("codesign", ["--verify", "--strict", built.appex]);
  const shown = await run("codesign", ["-d", "--entitlements", "-", "--xml", built.appex]);
  result.signed = true;
  result.entitlementsHaveGroup = shown.stdout.includes(appGroup);
}
console.log(JSON.stringify(result));
