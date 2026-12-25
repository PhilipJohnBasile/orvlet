#!/usr/bin/env node
// Read-only Launch Services check for "open files with Orvlet" (specs/dock-file-drop.md, row 762).
//
//   node scripts/verify-open-with-launch-services.mjs <path/to/App.app> [--samples <dir>] [--json <out>]
//
// For each sample file and folder it asks Launch Services, through JXA in osascript:
// - `NSWorkspace URLsForApplicationsToOpenURL:` — the applications Finder's Open With submenu lists;
// - `LSCanURLAcceptURL(..., kLSAcceptDefault)` — whether the app accepts the item as a drop on its
//   Dock icon (the Dock's acceptance test);
// - `NSWorkspace URLForApplicationToOpenURL:` — the effective default app (what a double-click
//   opens). Orvlet may be it only as the fallback for a type no other listed app opens.
// It never registers, unregisters or launches an application and never changes a default handler.
// Launch Services ignores applications inside temporary directories, so the app must be somewhere
// else (for example /Applications or a repository build folder) and already registered.
// Exit code 0 only when every sample is both listed and accepted, every limit sample (types only the
// wildcard claim is sure to reach) is still accepted by the Dock, every secret-bearing sample is
// accepted by the Dock but not listed, and the app is never the default where another app is listed.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";

/** Sample names; content does not matter, Launch Services types them by extension. */
export const OPEN_WITH_SAMPLE_FILES = [
  "notes.txt",
  "readme.md",
  "data.json",
  "config.yaml",
  "table.csv",
  "page.html",
  "doc.rtf",
  "script.py",
  "app.swift",
  "photo.jpg",
  "img.png",
  "photo.heic",
  "clip.mp4",
  "song.mp3",
  "voice.wav",
  "doc.pdf",
  "report.docx",
  "legacy.doc",
  "sheet.xlsx",
  "deck.pptx",
  "bundle.zip",
  "mail.eml",
  "card.vcf",
  "invite.ics",
  // Row 762 verifier round g1: fonts and dynamically typed (dyn.…) data files were not listed.
  "font.ttf",
  "font.otf",
  "font.woff2",
  "data.sqlite",
  "notebook.ipynb",
  "table.parquet",
  "events.jsonl",
  "model.safetensors",
  "model.gguf",
  "module.wasm",
  "scene.usdz",
  "part.stl",
  // Row 762 verifier round g1 (second report): coverage gaps.
  "archive.rar",
  "Main.kt",
  "movie.mkv",
  "Info.plist",
];
export const OPEN_WITH_SAMPLE_FOLDER = "projectdir";
/**
 * Types that only the wildcard claim is sure to reach (specs/dock-file-drop.md): an extension no
 * entry claims (left out of Open With) and an extensionless binary file (listing up to Launch
 * Services). Their listing is recorded, not required; the Dock must still accept them.
 */
export const OPEN_WITH_LIMIT_SAMPLES = ["unknown.zq7", "noextension", "Dockerfile"];
/**
 * Secret-bearing samples: the Dock must accept them, Open With must not list them. `.env` and
 * `.netrc` are typed exactly `public.data` (row 762 verifier round g1: a `public.data` claim listed
 * `.env` once the app had been launched).
 */
export const OPEN_WITH_EXCLUDED_SAMPLES = [".env", ".netrc", "x.env", "cert.pem", "id.p12"];

const JXA = `
ObjC.import('AppKit'); ObjC.import('CoreServices');
function run(argv) {
  const ws = $.NSWorkspace.sharedWorkspace;
  const app = $.NSURL.fileURLWithPath(argv[0]);
  const appPath = ObjC.unwrap(app.URLByStandardizingPath.path);
  const home = ObjC.unwrap($.NSHomeDirectory());
  const installedRoots = ['/Applications/', '/System/Applications/', '/System/Library/CoreServices/', home + '/Applications/'];
  const rows = [];
  for (const p of argv.slice(1)) {
    const url = $.NSURL.fileURLWithPath(p);
    const apps = ws.URLsForApplicationsToOpenURL(url);
    let listed = false;
    let otherAppCount = 0;
    let otherInstalledAppCount = 0;
    for (let i = 0; i < apps.count; i++) {
      const candidate = apps.objectAtIndex(i);
      const candidatePath = ObjC.unwrap(candidate.URLByStandardizingPath.path);
      if (candidatePath === appPath) { listed = true; continue; }
      const bundle = $.NSBundle.bundleWithURL(candidate);
      const id = bundle.isNil() || bundle.bundleIdentifier.isNil() ? '' : ObjC.unwrap(bundle.bundleIdentifier);
      // Other Orvlet builds (installed, Preview, archived copies) are the same app, not another one.
      if (id.startsWith('dev.orvlet.')) continue;
      otherAppCount += 1;
      if (installedRoots.some((root) => candidatePath.startsWith(root))) otherInstalledAppCount += 1;
    }
    const accepts = Ref();
    const status = $.LSCanURLAcceptURL(url, app, 0xFFFFFFFF, 1, accepts);
    const type = ws.typeOfFileError(p, null);
    const def = ws.URLForApplicationToOpenURL(url);
    const defaultPath = def.isNil() ? null : ObjC.unwrap(def.URLByStandardizingPath.path);
    rows.push({ name: p.split('/').pop(), contentType: type.isNil() ? null : ObjC.unwrap(type),
      openWithListed: listed, dockAccepts: status === 0 && accepts[0] === true, candidateCount: Number(apps.count), otherAppCount, otherInstalledAppCount,
      defaultApp: defaultPath === null ? null : defaultPath.split('/').pop(), defaultIsApp: defaultPath === appPath });
  }
  return JSON.stringify(rows);
}`;

export function createOpenWithSamples(dir) {
  mkdirSync(join(dir, OPEN_WITH_SAMPLE_FOLDER), { recursive: true });
  writeFileSync(join(dir, OPEN_WITH_SAMPLE_FOLDER, "README.md"), "# sample project\n");
  for (const name of OPEN_WITH_SAMPLE_FILES) writeFileSync(join(dir, name), "sample\n");
  // Binary content, so content sniffing cannot type the extensionless sample as text.
  for (const name of OPEN_WITH_LIMIT_SAMPLES) writeFileSync(join(dir, name), Buffer.from([0, 1, 2, 255, 254, 0]));
  for (const name of OPEN_WITH_EXCLUDED_SAMPLES) writeFileSync(join(dir, name), "SAMPLE_ONLY=not-a-secret\n");
  return [...OPEN_WITH_SAMPLE_FILES, OPEN_WITH_SAMPLE_FOLDER, ...OPEN_WITH_LIMIT_SAMPLES, ...OPEN_WITH_EXCLUDED_SAMPLES].map(
    (name) => join(dir, name),
  );
}

/**
 * Pure: the report for Launch Services rows. Ordinary samples must be listed and accepted; limit
 * samples must be accepted (their listing is recorded, not required); excluded (secret-bearing)
 * samples must be accepted and not listed. Effective defaults (Orvlet builds are not "other apps"):
 * - `fallbackDefaultFor`: the app is the default and no other app is listed (accepted, reported);
 * - `defaultOverOtherApps`: the app is the default although apps outside the Applications folders
 *   (for example a development build in a repository) are listed; Launch Services chose among weak
 *   claims (reported, not a failure);
 * - `displacedDefaults`: the app is the default although an installed app (/Applications,
 *   /System/Applications, CoreServices, ~/Applications) is listed: fails the check.
 */
export function summarizeOpenWithRows(rows) {
  const limit = new Set(OPEN_WITH_LIMIT_SAMPLES);
  const excluded = new Set(OPEN_WITH_EXCLUDED_SAMPLES);
  const samples = rows.filter((row) => !limit.has(row.name) && !excluded.has(row.name));
  const limits = rows.filter((row) => limit.has(row.name));
  const exclusions = rows.filter((row) => excluded.has(row.name));
  const listedCount = samples.filter((row) => row.openWithListed).length;
  const acceptedCount = samples.filter((row) => row.dockAccepts).length;
  const limitAcceptedCount = limits.filter((row) => row.dockAccepts).length;
  const listedSecrets = exclusions.filter((row) => row.openWithListed).map((row) => row.name);
  const refusedSecrets = exclusions.filter((row) => !row.dockAccepts).map((row) => row.name);
  const isDefault = rows.filter((row) => row.defaultIsApp === true);
  const others = (row) => Number(row.otherAppCount ?? Number(row.candidateCount) - 1);
  const installedOthers = (row) => Number(row.otherInstalledAppCount ?? others(row));
  const fallbackDefaultFor = isDefault.filter((row) => others(row) === 0).map((row) => row.name);
  const defaultOverOtherApps = isDefault
    .filter((row) => others(row) > 0 && installedOthers(row) === 0)
    .map((row) => row.name);
  const displacedDefaults = isDefault.filter((row) => installedOthers(row) > 0).map((row) => row.name);
  return {
    listedCount,
    acceptedCount,
    total: samples.length,
    unlisted: samples.filter((row) => !row.openWithListed).map((row) => row.name),
    limitSamples: limits.map((row) => ({ name: row.name, openWithListed: row.openWithListed, dockAccepts: row.dockAccepts })),
    excludedSamples: exclusions.map((row) => ({ name: row.name, openWithListed: row.openWithListed, dockAccepts: row.dockAccepts })),
    listedSecrets,
    fallbackDefaultFor,
    defaultOverOtherApps,
    displacedDefaults,
    ok:
      listedCount === samples.length &&
      acceptedCount === samples.length &&
      limitAcceptedCount === limits.length &&
      listedSecrets.length === 0 &&
      refusedSecrets.length === 0 &&
      displacedDefaults.length === 0,
  };
}

export function queryLaunchServices(appPath, samplePaths) {
  const out = execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", JXA, appPath, ...samplePaths], {
    encoding: "utf8",
    timeout: 60_000,
  });
  return JSON.parse(out);
}

function parseArgs(argv) {
  const args = { app: null, samples: null, json: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--samples") args.samples = argv[++i];
    else if (argv[i] === "--json") args.json = argv[++i];
    else if (!args.app) args.app = argv[i];
  }
  return args;
}

async function main() {
  if (process.platform !== "darwin") throw new Error("Launch Services exists only on macOS.");
  const args = parseArgs(process.argv.slice(2));
  if (!args.app || !existsSync(join(args.app, "Contents", "Info.plist"))) {
    throw new Error("Usage: verify-open-with-launch-services.mjs <path/to/App.app> [--samples <dir>] [--json <out>]");
  }
  const appPath = resolve(args.app);
  const ownSamples = !args.samples;
  const sampleDir = args.samples ? resolve(args.samples) : mkdtempSync(join(tmpdir(), "orvlet-open-with-"));
  try {
    const rows = queryLaunchServices(appPath, createOpenWithSamples(sampleDir));
    const summary = summarizeOpenWithRows(rows);
    const report = { app: appPath, checkedAt: new Date().toISOString(), ...summary, rows };
    const text = JSON.stringify(report, null, 2);
    if (args.json) writeFileSync(args.json, `${text}\n`);
    console.log(text);
    process.exitCode = summary.ok ? 0 : 1;
  } finally {
    if (ownSamples) rmSync(sampleDir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  });
}
