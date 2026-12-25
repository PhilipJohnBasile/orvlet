// Run with: node --import tsx --test tests/open-files-with-orvlet.test.ts
// specs/dock-file-drop.md: files opened with Orvlet (Open With, Dock drop, another app, Services)
// are queued by Main and attached to a new task's draft; folders open as projects. Covers the queue,
// classification, the take filter, the packaged Info.plist document type (real plutil round trip on
// a temporary plist), the Services installed in a temporary HOME and their scripts run with
// /usr/bin/open replaced by a recorder, and the renderer's attach rule. Nothing is launched.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import {
  MAX_PENDING_OPENED_FILES,
  classifyOpenedPath,
  createOpenedFilesQueue,
  adoptSelectionFile,
  createSettingLatch,
  filterExistingFiles,
  isSelectionFile,
  statOpenedPathKind,
} from "../packages/desktop/src/main/openedFilesQueue.ts";
import {
  SEND_FILES_SERVICE_NAME,
  SEND_TEXT_SERVICE_NAME,
  buildSendFilesScript,
  buildSendTextScript,
  installSendToOrvletServices,
  removeSendToOrvletServices,
  resolveAppBundlePath,
  shellQuote,
} from "../packages/desktop/src/main/desktopSendToOrvletServices.ts";
import {
  FORBIDDEN_OPEN_WITH_EXTENSIONS,
  OPEN_ANY_FILE_TYPE_NAME,
  OPEN_DATA_FILE_EXTENSIONS,
  OPEN_DATA_FILES_TYPE_NAME,
  OPEN_DOCUMENTS_CONTENT_TYPES,
  OPEN_DOCUMENTS_TYPE_NAME,
  OPEN_WITH_DOCUMENT_TYPES,
  SECRET_BEARING_EXTENSIONS,
  addOpenAnyFileDocumentType,
  withOpenAnyFileDocumentType,
} from "../packages/desktop/scripts/document-types.mjs";
import { runCommandAndReadStdout } from "../scripts/spawn-command.mjs";
import {
  OPEN_WITH_EXCLUDED_SAMPLES,
  OPEN_WITH_LIMIT_SAMPLES,
  OPEN_WITH_SAMPLE_FILES,
  summarizeOpenWithRows,
} from "../scripts/verify-open-with-launch-services.mjs";
import { composerAcceptsPaths, isPathsAddToChatEvent } from "../packages/ui/src/lib/pathsAddToChat.ts";
import { attachOpenedFilesWhenReady } from "../packages/ui/src/lib/openedFilesAttach.ts";
import { appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";

const exec = promisify(execFile);
const logger = { info: () => undefined, warn: () => undefined };

test("the queue keeps absolute non-bundle paths, deduplicated and capped, and notifies", () => {
  let notified = 0;
  const queue = createOpenedFilesQueue(() => (notified += 1));
  queue.enqueue(["relative.txt", "/x/tool.mcpb", "/x/tool.DXT"]);
  assert.equal(queue.size, 0);
  assert.equal(notified, 0);
  queue.enqueue(["/a.pdf", "/b.png", "/a.pdf"]);
  assert.deepEqual(queue.take(), ["/a.pdf", "/b.png"]);
  assert.deepEqual(queue.take(), []);
  queue.enqueue(Array.from({ length: MAX_PENDING_OPENED_FILES + 5 }, (_, index) => `/f${index}`));
  const taken = queue.take();
  assert.equal(taken.length, MAX_PENDING_OPENED_FILES);
  assert.equal(taken[0], "/f5");
  assert.equal(notified, 2);
});

test("classification and the take filter use the real filesystem", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-open-files-"));
  const file = join(dir, "notes.md");
  await writeFile(file, "# notes");
  assert.equal(await statOpenedPathKind(file), "file");
  assert.equal(await statOpenedPathKind(dir), "folder");
  assert.equal(await statOpenedPathKind(join(dir, "gone")), "missing");
  assert.equal(await classifyOpenedPath("relative", statOpenedPathKind), "missing");
  assert.equal(await classifyOpenedPath(join(dir, "x.mcpb"), async () => "file"), "missing");
  assert.deepEqual(await filterExistingFiles([file, dir, join(dir, "gone")]), [file]);
  await rm(dir, { recursive: true, force: true });
});

const OPEN_WITH_NAMES = ["MCP Bundle", OPEN_ANY_FILE_TYPE_NAME, OPEN_DOCUMENTS_TYPE_NAME, OPEN_DATA_FILES_TYPE_NAME];
const entryNames = (plist: { CFBundleDocumentTypes: Array<{ CFBundleTypeName: string }> }) =>
  plist.CFBundleDocumentTypes.map((entry) => entry.CFBundleTypeName);

test("the packaged Info.plist gains Alternate viewer types for any file, documents and data files", async () => {
  const base = { CFBundleDocumentTypes: [{ CFBundleTypeName: "MCP Bundle", CFBundleTypeExtensions: ["mcpb"] }] };
  const next = withOpenAnyFileDocumentType(base);
  assert.deepEqual(entryNames(next), OPEN_WITH_NAMES);
  const [, anyFile, documents, dataFiles] = next.CFBundleDocumentTypes;
  for (const added of [anyFile, documents, dataFiles]) {
    assert.equal(added.LSHandlerRank, "Alternate");
    assert.equal(added.CFBundleTypeRole, "Viewer");
  }
  assert.deepEqual(anyFile.LSItemContentTypes, ["public.item", "public.folder"]);
  // Finder's Open With list skips Launch Services wildcard claims (public.data/item/content) for
  // files, so the documents entry must name explicit families and never a wildcard type.
  assert.deepEqual(documents.LSItemContentTypes, [...OPEN_DOCUMENTS_CONTENT_TYPES]);
  for (const wildcard of ["public.data", "public.item", "public.content", "public.folder", "public.directory"]) {
    assert.ok(!documents.LSItemContentTypes.includes(wildcard), `${wildcard} is a wildcard claim`);
  }
  for (const family of ["public.text", "public.image", "com.adobe.pdf", "public.audiovisual-content"]) {
    assert.ok(documents.LSItemContentTypes.includes(family), family);
  }
  assert.equal(withOpenAnyFileDocumentType(next), next);
  // A plist from an older build that has only the any-file entry gains the other two once.
  const older = { CFBundleDocumentTypes: [base.CFBundleDocumentTypes[0], anyFile] };
  assert.deepEqual(entryNames(withOpenAnyFileDocumentType(older)), OPEN_WITH_NAMES);
  // The frozen constants are not shared with the returned plist.
  documents.LSItemContentTypes.push("x.test");
  dataFiles.CFBundleTypeExtensions.push("x-test");
  assert.ok(!OPEN_DOCUMENTS_CONTENT_TYPES.includes("x.test"));
  assert.ok(!OPEN_DATA_FILE_EXTENSIONS.includes("x-test"));

  const dir = await mkdtemp(join(tmpdir(), "orvlet-plist-test-"));
  const plist = join(dir, "Info.plist");
  await writeFile(
    plist,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleName</key><string>Orvlet</string>
<key>CFBundleDocumentTypes</key><array><dict><key>CFBundleTypeName</key><string>MCP Bundle</string>
<key>CFBundleTypeExtensions</key><array><string>mcpb</string></array></dict></array></dict></plist>`,
  );
  assert.equal(addOpenAnyFileDocumentType(plist, runCommandAndReadStdout), true);
  await exec("/usr/bin/plutil", ["-lint", plist]);
  const json = JSON.parse((await exec("/usr/bin/plutil", ["-convert", "json", "-o", "-", plist])).stdout);
  assert.equal(json.CFBundleName, "Orvlet");
  assert.deepEqual(entryNames(json), OPEN_WITH_NAMES);
  assert.deepEqual(json.CFBundleDocumentTypes[2].LSItemContentTypes, [...OPEN_DOCUMENTS_CONTENT_TYPES]);
  assert.deepEqual(json.CFBundleDocumentTypes[3].CFBundleTypeExtensions, [...OPEN_DATA_FILE_EXTENSIONS]);
  assert.equal(addOpenAnyFileDocumentType(plist, runCommandAndReadStdout), false);
  await rm(dir, { recursive: true, force: true });
});

// Regression (row 762, verifier round g1): Launch Services left Orvlet out of Finder's Open With for
// fonts (.ttf), SQLite databases (.sqlite) and Jupyter notebooks (.ipynb), because fonts were outside
// the claimed families and the other two have only dynamic `dyn.…` types that no content-type claim
// can name. The Dock drop still accepted them through the wildcard claim.
test("fonts, 3D content and dynamically typed data files are claimed without a wildcard", () => {
  const plist = withOpenAnyFileDocumentType({});
  const documents = plist.CFBundleDocumentTypes.find((entry: { CFBundleTypeName: string }) => entry.CFBundleTypeName === OPEN_DOCUMENTS_TYPE_NAME);
  const dataFiles = plist.CFBundleDocumentTypes.find((entry: { CFBundleTypeName: string }) => entry.CFBundleTypeName === OPEN_DATA_FILES_TYPE_NAME);
  assert.ok(documents.LSItemContentTypes.includes("public.font"), "public.font covers .ttf, .otf and .woff2");
  assert.ok(documents.LSItemContentTypes.includes("public.3d-content"));
  for (const extension of ["ipynb", "sqlite", "sqlite3", "db", "parquet", "jsonl", "safetensors", "gguf", "wasm"]) {
    assert.ok(dataFiles.CFBundleTypeExtensions.includes(extension), extension);
  }
  // Launch Services ignores CFBundleTypeExtensions on an entry that names content types.
  assert.equal(dataFiles.LSItemContentTypes, undefined);
  // `*` is the classic wildcard extension: Launch Services leaves it out of Open With like public.data.
  assert.ok(!dataFiles.CFBundleTypeExtensions.includes("*"));
  for (const extension of dataFiles.CFBundleTypeExtensions) {
    assert.match(extension, /^[a-z0-9]+$/, `${extension} is a bare lower-case extension`);
  }
  assert.equal(new Set(dataFiles.CFBundleTypeExtensions).size, dataFiles.CFBundleTypeExtensions.length);
  // Secret-bearing files are not suggested in Open With.
  for (const secret of ["env", "pem", "p12", "pfx", "key", "netrc", "npmrc", "kdbx", "ppk"]) {
    assert.ok(SECRET_BEARING_EXTENSIONS.includes(secret), secret);
    assert.ok(!dataFiles.CFBundleTypeExtensions.includes(secret), secret);
  }
  for (const forbidden of FORBIDDEN_OPEN_WITH_EXTENSIONS) {
    assert.ok(!dataFiles.CFBundleTypeExtensions.includes(forbidden), forbidden);
  }
});

// Regression (row 762, verifier round g1, second report): a file named exactly `.env` (no extension,
// typed `public.data`) was listed in Finder's Open With, because the any-file entry claimed
// `public.data` and Launch Services lists a launched app that claims exactly `public.data` for every
// extensionless file. `public.item` keeps the Dock drop and is not listed (probe in the receipt).
test("no open-with entry claims public.data exactly, so extensionless dotfiles such as .env are not listed", () => {
  for (const type of OPEN_WITH_DOCUMENT_TYPES) {
    assert.ok(!(type.LSItemContentTypes ?? []).includes("public.data"), type.CFBundleTypeName);
  }
  const plist = withOpenAnyFileDocumentType({});
  const anyFile = plist.CFBundleDocumentTypes.find((entry: { CFBundleTypeName: string }) => entry.CFBundleTypeName === OPEN_ANY_FILE_TYPE_NAME);
  // public.item still reaches every file and package for the Dock; public.folder lists folders.
  assert.deepEqual(anyFile.LSItemContentTypes, ["public.item", "public.folder"]);
  // An older plist whose entries still claim public.data, `*` or a secret extension loses them.
  const older = {
    CFBundleDocumentTypes: [
      { CFBundleTypeName: OPEN_ANY_FILE_TYPE_NAME, CFBundleTypeRole: "Viewer", LSHandlerRank: "Alternate", LSItemContentTypes: ["public.data", "public.folder"] },
      { CFBundleTypeName: OPEN_DATA_FILES_TYPE_NAME, CFBundleTypeRole: "Viewer", LSHandlerRank: "Alternate", CFBundleTypeExtensions: ["ipynb", "*", "ENV", "pem"] },
    ],
  };
  const next = withOpenAnyFileDocumentType(older);
  const [oldAny, oldData] = next.CFBundleDocumentTypes;
  assert.deepEqual(oldAny.LSItemContentTypes, ["public.folder", "public.item"]);
  for (const forbidden of ["*", "ENV", "pem"]) assert.ok(!oldData.CFBundleTypeExtensions.includes(forbidden), forbidden);
  assert.ok(oldData.CFBundleTypeExtensions.includes("ipynb"));
  assert.equal(withOpenAnyFileDocumentType(next), next);
  assert.deepEqual(older.CFBundleDocumentTypes[0].LSItemContentTypes, ["public.data", "public.folder"]);
});

// Regression (row 762, verifier round g1, second report): .rar, .kt, .mkv and .plist were not listed.
test("archives, Kotlin, Matroska and property lists are claimed by extension", () => {
  for (const extension of ["rar", "kt", "kts", "mkv", "plist", "zst", "scala", "srt"]) {
    assert.ok(OPEN_DATA_FILE_EXTENSIONS.includes(extension), extension);
  }
  for (const binary of ["exe", "dll", "dylib", "so", "o", "a", "pyc", "class", "msi", "deb", "rpm"]) {
    assert.ok(!OPEN_DATA_FILE_EXTENSIONS.includes(binary), binary);
  }
  for (const name of ["archive.rar", "Main.kt", "movie.mkv", "Info.plist"]) assert.ok(OPEN_WITH_SAMPLE_FILES.includes(name), name);
});

test("the Launch Services check samples the regression types and requires the Dock for limit types", () => {
  for (const name of ["font.ttf", "data.sqlite", "notebook.ipynb"]) assert.ok(OPEN_WITH_SAMPLE_FILES.includes(name), name);
  const row = (name: string, openWithListed: boolean, dockAccepts: boolean) => ({ name, openWithListed, dockAccepts });
  const listedAll = OPEN_WITH_SAMPLE_FILES.map((name: string) => row(name, true, true));
  const limits = OPEN_WITH_LIMIT_SAMPLES.map((name: string) => row(name, false, true));
  const good = summarizeOpenWithRows([...listedAll, ...limits]);
  assert.equal(good.ok, true);
  assert.equal(good.total, OPEN_WITH_SAMPLE_FILES.length);
  assert.deepEqual(good.unlisted, []);
  // An unlisted ordinary sample (the round g1 defect: .ttf, .sqlite, .ipynb) fails the check.
  const fontMissing = summarizeOpenWithRows([
    ...listedAll.map((entry: { name: string }) => (entry.name === "font.ttf" ? row("font.ttf", false, true) : entry)),
    ...limits,
  ]);
  assert.equal(fontMissing.ok, false);
  assert.deepEqual(fontMissing.unlisted, ["font.ttf"]);
  // A limit sample may be unlisted but must still be accepted by the Dock.
  const limitRejected = summarizeOpenWithRows([...listedAll, row(OPEN_WITH_LIMIT_SAMPLES[0], false, false)]);
  assert.equal(limitRejected.ok, false);
  // Secret-bearing samples: the Dock accepts them and Open With must not list them (.env regression).
  const secrets = OPEN_WITH_EXCLUDED_SAMPLES.map((name: string) => row(name, false, true));
  assert.ok(OPEN_WITH_EXCLUDED_SAMPLES.includes(".env"));
  assert.equal(summarizeOpenWithRows([...listedAll, ...limits, ...secrets]).ok, true);
  const envListed = summarizeOpenWithRows([
    ...listedAll,
    ...limits,
    ...secrets.map((entry: { name: string }) => (entry.name === ".env" ? row(".env", true, true) : entry)),
  ]);
  assert.equal(envListed.ok, false);
  assert.deepEqual(envListed.listedSecrets, [".env"]);
  assert.equal(envListed.total, OPEN_WITH_SAMPLE_FILES.length);
  const envRefused = summarizeOpenWithRows([...listedAll, ...limits, row(".env", false, false)]);
  assert.equal(envRefused.ok, false);
});

// Regression (row 762, verifier round g1, second report): rank Alternate does not stop Launch
// Services from making Orvlet the default for a type no other app claims. That fallback is accepted
// and reported; taking the default from an installed app is not.
test("the Launch Services check reports fallback defaults and fails when an installed app's default is displaced", () => {
  const row = (name: string, otherAppCount: number, otherInstalledAppCount: number, defaultIsApp: boolean) => ({
    name,
    openWithListed: true,
    dockAccepts: true,
    otherAppCount,
    otherInstalledAppCount,
    defaultIsApp,
  });
  const limits = OPEN_WITH_LIMIT_SAMPLES.map((name: string) => ({ name, openWithListed: false, dockAccepts: true }));
  const withRow = (replacement: ReturnType<typeof row>) => [
    ...OPEN_WITH_SAMPLE_FILES.map((name: string) => (name === replacement.name ? replacement : row(name, 2, 2, false))),
    ...limits,
  ];
  // No other app opens .parquet: the fallback default is accepted and reported.
  const fallback = summarizeOpenWithRows(withRow(row("table.parquet", 0, 0, true)));
  assert.equal(fallback.ok, true);
  assert.deepEqual(fallback.fallbackDefaultFor, ["table.parquet"]);
  assert.deepEqual(fallback.displacedDefaults, []);
  // Only a development build outside the Applications folders claims .wasm (measured: Nova in a
  // repository folder): reported, not a failure.
  const weak = summarizeOpenWithRows(withRow(row("module.wasm", 1, 0, true)));
  assert.equal(weak.ok, true);
  assert.deepEqual(weak.defaultOverOtherApps, ["module.wasm"]);
  // An installed app lists .ipynb and Orvlet became its default: fails.
  const displaced = summarizeOpenWithRows(withRow(row("notebook.ipynb", 1, 1, true)));
  assert.equal(displaced.ok, false);
  assert.deepEqual(displaced.displacedDefaults, ["notebook.ipynb"]);
});

test("a same-named entry from an older build gains the content types and extensions it lacks, once", () => {
  const olderDocuments = {
    CFBundleTypeName: OPEN_DOCUMENTS_TYPE_NAME,
    CFBundleTypeRole: "Viewer",
    LSHandlerRank: "Alternate",
    LSItemContentTypes: ["public.text", "public.image", "x.custom"],
  };
  const olderData = { CFBundleTypeName: OPEN_DATA_FILES_TYPE_NAME, CFBundleTypeExtensions: ["ipynb", "custom"] };
  const older = { CFBundleDocumentTypes: [olderDocuments, olderData] };
  const next = withOpenAnyFileDocumentType(older);
  assert.notEqual(next, older);
  assert.deepEqual(entryNames(next), [OPEN_DOCUMENTS_TYPE_NAME, OPEN_DATA_FILES_TYPE_NAME, OPEN_ANY_FILE_TYPE_NAME]);
  const [documents, dataFiles] = next.CFBundleDocumentTypes;
  // Kept in order, owner additions preserved, nothing duplicated.
  assert.deepEqual(documents.LSItemContentTypes.slice(0, 3), ["public.text", "public.image", "x.custom"]);
  assert.ok(documents.LSItemContentTypes.includes("public.font"));
  assert.equal(new Set(documents.LSItemContentTypes).size, documents.LSItemContentTypes.length);
  assert.deepEqual(dataFiles.CFBundleTypeExtensions.slice(0, 2), ["ipynb", "custom"]);
  assert.ok(dataFiles.CFBundleTypeExtensions.includes("sqlite"));
  assert.equal(new Set(dataFiles.CFBundleTypeExtensions).size, dataFiles.CFBundleTypeExtensions.length);
  // The input is not mutated and the merged plist is stable.
  assert.deepEqual(olderDocuments.LSItemContentTypes, ["public.text", "public.image", "x.custom"]);
  assert.equal(withOpenAnyFileDocumentType(next), next);
});

test("the app bundle path comes from the running executable", () => {
  assert.equal(resolveAppBundlePath("/Applications/Orvlet.app/Contents/MacOS/Orvlet"), "/Applications/Orvlet.app");
  assert.equal(resolveAppBundlePath("/usr/local/bin/node"), null);
  assert.equal(shellQuote("/Apps/It's.app"), `'/Apps/It'\\''s.app'`);
});

test("services install into ~/Library/Services as valid plists, only rewritten on change", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-services-home-"));
  let refreshed = 0;
  const options = {
    platform: "darwin" as const,
    execPath: "/Applications/Orvlet.app/Contents/MacOS/Orvlet",
    homeDir: home,
    logger,
    refreshServicesIndex: () => (refreshed += 1),
  };
  assert.equal(await installSendToOrvletServices(options), true);
  for (const name of [SEND_FILES_SERVICE_NAME, SEND_TEXT_SERVICE_NAME]) {
    const contents = join(home, "Library", "Services", `${name}.workflow`, "Contents");
    await exec("/usr/bin/plutil", ["-lint", join(contents, "Info.plist")]);
    await exec("/usr/bin/plutil", ["-lint", join(contents, "document.wflow")]);
    assert.equal(await readFile(join(contents, "document.wflow"), "utf8"), await readFile(join(contents, "Resources", "document.wflow"), "utf8"));
    const info = await readFile(join(contents, "Info.plist"), "utf8");
    assert.match(info, new RegExp(`<string>${name}</string>`, "u"));
  }
  const filesInfo = await readFile(join(home, "Library/Services", `${SEND_FILES_SERVICE_NAME}.workflow/Contents/Info.plist`), "utf8");
  assert.match(filesInfo, /NSSendFileTypes[\s\S]*public\.item/u);
  assert.match(filesInfo, /com\.apple\.finder/u);
  const textInfo = await readFile(join(home, "Library/Services", `${SEND_TEXT_SERVICE_NAME}.workflow/Contents/Info.plist`), "utf8");
  assert.match(textInfo, /NSSendTypes[\s\S]*public\.utf8-plain-text/u);
  assert.doesNotMatch(textInfo, /NSRequiredContext/u);
  assert.equal(refreshed, 1);
  await installSendToOrvletServices(options);
  assert.equal(refreshed, 1);
  assert.equal(await installSendToOrvletServices({ ...options, execPath: "/usr/local/bin/node" }), false);
  assert.equal(await installSendToOrvletServices({ ...options, platform: "linux" }), false);
  await rm(home, { recursive: true, force: true });
});

async function runServiceScript(script: string, args: string[]) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-service-run-"));
  const record = join(dir, "open-calls.txt");
  const recorder = join(dir, "open");
  await writeFile(recorder, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> ${shellQuote(record)}; done\n`);
  await chmod(recorder, 0o755);
  const scriptPath = join(dir, "service.sh");
  await writeFile(scriptPath, script.replaceAll("/usr/bin/open", recorder));
  await exec("/bin/zsh", [scriptPath, ...args], { env: { ...process.env, TMPDIR: dir } });
  const calls = (await readFile(record, "utf8").catch(() => "")).split("\n").filter(Boolean);
  return { dir, calls };
}

test("Send Files hands the selected files to this app with open -a", async () => {
  const app = "/Applications/My Orvlet.app";
  const { dir, calls } = await runServiceScript(buildSendFilesScript(app), ["/tmp/a b.pdf", "/tmp/c.png"]);
  assert.deepEqual(calls, ["-a", app, "/tmp/a b.pdf", "/tmp/c.png"]);
  const empty = await runServiceScript(buildSendFilesScript(app), []);
  assert.deepEqual(empty.calls, []);
  await rm(dir, { recursive: true, force: true });
  await rm(empty.dir, { recursive: true, force: true });
});

test("Send Text writes the selection to a private text file and opens it with this app", async () => {
  const app = "/Applications/Orvlet.app";
  const text = "Line one\n$(echo not run) `and` 'quotes'";
  const { dir, calls } = await runServiceScript(buildSendTextScript(app), [text]);
  assert.equal(calls[0], "-a");
  assert.equal(calls[1], app);
  const file = calls[2]!;
  assert.match(file, /orvlet-selection\.[^/]+\/Selected text\.txt$/u);
  assert.equal(await readFile(file, "utf8"), text);
  assert.equal(((await stat(join(file, ".."))).mode & 0o077), 0);
  await rm(dir, { recursive: true, force: true });
});

test("only the new-task draft composer of the target project takes the paths", () => {
  const detail = { paths: ["/a.pdf"], workspaceKey: "/proj" };
  assert.equal(composerAcceptsPaths(detail, { workspaceKey: "/proj", isNewTaskDraft: true }), true);
  assert.equal(composerAcceptsPaths(detail, { workspaceKey: "/proj", isNewTaskDraft: false }), false);
  assert.equal(composerAcceptsPaths(detail, { workspaceKey: "/other", isNewTaskDraft: true }), false);
  const event = { type: "orvlet:add-paths-to-chat", detail } as unknown as Event;
  assert.equal(isPathsAddToChatEvent(event), true);
  assert.equal(isPathsAddToChatEvent({ type: "orvlet:add-paths-to-chat", detail: { paths: [1], workspaceKey: "/p" } } as unknown as Event), false);
});

test("the renderer keeps offering the paths until the draft composer takes them, then stops", async () => {
  const offers: string[] = [];
  let key: string | null = null;
  const scheduled: Array<() => void> = [];
  const pending = attachOpenedFilesWhenReady({
    paths: ["/a.pdf"],
    workspaceKey: () => key,
    offer: (detail) => {
      offers.push(detail.workspaceKey);
      return offers.length >= 2;
    },
    schedule: (callback) => scheduled.push(callback),
    timeoutMs: 1000,
    intervalMs: 100,
  });
  assert.equal(offers.length, 0);
  key = "/proj";
  scheduled.shift()!();
  scheduled.shift()!();
  assert.equal(await pending, true);
  assert.deepEqual(offers, ["/proj", "/proj"]);
  assert.equal(scheduled.length, 0);

  const never = attachOpenedFilesWhenReady({
    paths: ["/a.pdf"],
    workspaceKey: () => "/proj",
    offer: () => false,
    schedule: (callback) => callback(),
    timeoutMs: 300,
    intervalMs: 100,
  });
  assert.equal(await never, false);
});

test("Send Text: only a real selection folder in the temp dir is adopted, and only its file is deleted", async () => {
  const uid = process.getuid!();
  const tmp = await mkdtemp(join(tmpdir(), "orvlet-tmp-"));
  const options = { servicesEnabled: true, tmpDir: tmp, uid };
  const makeSelection = async (base: string, mode = 0o700) => {
    const folder = join(base, "orvlet-selection.Ab12Cd");
    await mkdir(folder);
    await chmod(folder, mode);
    await writeFile(join(folder, "Selected text.txt"), "the selected text");
    return { folder, file: join(folder, "Selected text.txt") };
  };
  const attach = async (text: string) => {
    assert.equal(text, "the selected text");
    return "/orvlet/tmp/paste-attachments/Selected text-1234.txt";
  };

  const good = await makeSelection(tmp);
  assert.equal(await adoptSelectionFile(good.file, attach, options), "/orvlet/tmp/paste-attachments/Selected text-1234.txt");
  await assert.rejects(stat(good.folder), "the empty selection folder is removed");

  // The reviewer's repro: a folder named like a selection elsewhere on disk, with a 2 MB
  // "Selected text.txt" and a sibling file. Nothing may be deleted, and the path is returned as is.
  const docs = await mkdtemp(join(tmpdir(), "orvlet-docs-"));
  const backup = join(docs, "orvlet-selection.backup1");
  await mkdir(backup);
  await writeFile(join(backup, "Selected text.txt"), Buffer.alloc(2 * 1024 * 1024, 65));
  await writeFile(join(backup, "other.txt"), "keep me");
  assert.equal(await adoptSelectionFile(join(backup, "Selected text.txt"), attach, options), join(backup, "Selected text.txt"));
  assert.equal((await readdir(backup)).sort().join(","), "Selected text.txt,other.txt");

  // Inside the temp dir but too large, wrong mode, or the setting off: passed through, nothing deleted.
  const big = join(tmp, "orvlet-selection.Big123");
  await mkdir(big, { mode: 0o700 });
  await writeFile(join(big, "Selected text.txt"), Buffer.alloc(2 * 1024 * 1024, 65));
  assert.equal(await adoptSelectionFile(join(big, "Selected text.txt"), attach, options), join(big, "Selected text.txt"));
  assert.deepEqual(await readdir(big), ["Selected text.txt"]);
  const open = await makeSelection(await mkdtemp(join(tmp, "nested-")), 0o700);
  assert.equal(await adoptSelectionFile(open.file, attach, options), open.file, "not directly inside the temp dir");
  const loose = join(tmp, "orvlet-selection.Loose1");
  await mkdir(loose);
  await chmod(loose, 0o755);
  await writeFile(join(loose, "Selected text.txt"), "the selected text");
  assert.equal(await adoptSelectionFile(join(loose, "Selected text.txt"), attach, options), join(loose, "Selected text.txt"), "mode 0755 is not ours");
  const off = await makeSelection(await mkdtemp(join(tmpdir(), "orvlet-tmp2-")));
  assert.equal(await adoptSelectionFile(off.file, attach, { ...options, servicesEnabled: false }), off.file);
  assert.equal(await readFile(off.file, "utf8"), "the selected text", "setting off: untouched");
  // A sibling left in a real selection folder keeps the folder (never recursive).
  const withSibling = join(tmp, "orvlet-selection.Sib123");
  await mkdir(withSibling, { mode: 0o700 });
  await writeFile(join(withSibling, "Selected text.txt"), "the selected text");
  await writeFile(join(withSibling, "note.txt"), "x");
  await adoptSelectionFile(join(withSibling, "Selected text.txt"), attach, options);
  assert.deepEqual(await readdir(withSibling), ["note.txt"]);
  assert.equal(isSelectionFile("/Users/me/report.pdf"), false);
  await rm(tmp, { recursive: true, force: true });
  await rm(docs, { recursive: true, force: true });
});

test("the Services are removed when turned off; the folder service is kept", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-services-off-"));
  const options = { platform: "darwin" as const, execPath: "/Applications/Orvlet.app/Contents/MacOS/Orvlet", homeDir: home, logger, refreshServicesIndex: () => undefined };
  await installSendToOrvletServices(options);
  await mkdir(join(home, "Library/Services/Open in Orvlet.workflow"), { recursive: true });
  assert.equal(await removeSendToOrvletServices({ ...options, execPath: "/Applications/Other Orvlet.app/Contents/MacOS/Orvlet" }), false, "another app's services are left alone");
  assert.equal(await removeSendToOrvletServices(options), true);
  assert.deepEqual((await readdir(join(home, "Library/Services"))).sort(), ["Open in Orvlet.workflow"]);
  assert.equal(await removeSendToOrvletServices(options), false, "nothing to remove");
  assert.equal(appSettingsSchema.parse({}).sendToOrvletServices, false, "off by default");
  await rm(home, { recursive: true, force: true });
});

test("cold start: a selection opened before the settings are read waits for the setting", async () => {
  const latch = createSettingLatch<boolean>();
  const tmp = await mkdtemp(join(tmpdir(), "orvlet-cold-"));
  const folder = join(tmp, "orvlet-selection.Cold12");
  await mkdir(folder, { mode: 0o700 });
  await chmod(folder, 0o700);
  const file = join(folder, "Selected text.txt");
  await writeFile(file, "cold start text");
  // The open-file handler asks for the setting before the app is ready …
  const routed = latch.get().then((servicesEnabled) =>
    adoptSelectionFile(file, async () => "/orvlet/tmp/paste-attachments/cold.txt", { servicesEnabled, tmpDir: tmp, uid: process.getuid!() }),
  );
  let settled = false;
  void routed.then(() => (settled = true));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(settled, false, "it waits instead of treating the setting as off");
  // … and the startup settings read then says the Services are on.
  latch.set(true);
  assert.equal(await routed, "/orvlet/tmp/paste-attachments/cold.txt");
  await assert.rejects(stat(folder));
  latch.set(false);
  assert.equal(await latch.get(), false, "later changes are seen");
  await rm(tmp, { recursive: true, force: true });
});
