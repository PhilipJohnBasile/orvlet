// Run with: pnpm exec tsx --test packages/services/test/designSystems.test.ts
// Design systems (specs/design-systems.md): contained, bounded, non-destructive package import with
// per-item outcomes; immutable licensed versions; one version applied to two artifacts.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { crc32, deflateRawSync } from "node:zlib";
import { createArtifactStore } from "../src/artifacts/artifactStore.js";
import { withDesignSystems } from "../src/artifacts/designSystems.js";

const run = promisify(execFile);
const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

interface RawEntry {
  name: string | Buffer;
  data: Buffer;
  mode?: number;
  deflate?: boolean;
  badCrc?: boolean;
}

/** A ZIP writer that can produce hostile entries the system `zip` tool refuses to create. */
function buildZip(entries: RawEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.isBuffer(entry.name) ? entry.name : Buffer.from(entry.name, "utf8");
    const body = entry.deflate ? deflateRawSync(entry.data) : entry.data;
    const checksum = (crc32(entry.data) ^ (entry.badCrc ? 1 : 0)) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(entry.deflate ? 8 : 0, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(entry.deflate ? 8 : 0, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((entry.mode ?? 0o100644) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + body.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const MANIFEST = {
  schema: 1,
  id: "acme",
  name: "Acme",
  version: "1.0.0",
  license: "MIT",
  tokens: { "color.primary": "#0a7d4f", "space.2": "8px", "radius.card": "12px" },
  components: [{ name: "button", path: "components/button.css" }],
  assets: [
    { path: "assets/logo.svg", source: "drawn for the fixture" },
    { path: "assets/photo.png", license: "NOASSERTION" },
  ],
  fonts: [
    { family: "Acme Sans", path: "fonts/acme-sans.woff2", license: "OFL-1.1", fallback: "system-ui, sans-serif" },
    { family: "Remote Serif", url: "https://fonts.example.invalid/remote-serif.woff2", fallback: "Georgia, serif" },
  ],
};
const BUTTON_CSS = ".ds-button { background: var(--ds-color-primary); border-radius: var(--ds-radius-card); }\n";
const LOGO_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>\n';
const FONT = Buffer.concat([Buffer.from("wOF2"), randomBytes(64)]);
const PHOTO = Buffer.from("89504e470d0a1a0a", "hex");

async function packageFolder(dir: string, manifest: object = MANIFEST, button = BUTTON_CSS) {
  const root = join(dir, "acme-design-system");
  for (const sub of ["components", "assets", "fonts"]) await mkdir(join(root, sub), { recursive: true });
  await writeFile(join(root, "design-system.json"), JSON.stringify(manifest, null, 2));
  await writeFile(join(root, "components/button.css"), button);
  await writeFile(join(root, "assets/logo.svg"), LOGO_SVG);
  await writeFile(join(root, "assets/photo.png"), PHOTO);
  await writeFile(join(root, "fonts/acme-sans.woff2"), FONT);
  await writeFile(join(root, "README.txt"), "not declared by the manifest");
  return root;
}

/** Real archive made by the system `zip` tool from a folder (one top-level folder, as Finder does). */
async function systemZip(base: string, name: string, manifest: object = MANIFEST, button = BUTTON_CSS) {
  const dir = join(base, `src-${name}`);
  await mkdir(dir);
  await packageFolder(dir, manifest, button);
  const archive = join(base, `${name}.zip`);
  await run("zip", ["-q", "-r", "-X", archive, "acme-design-system"], { cwd: dir });
  return archive;
}

async function tree(dir: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  const walk = async (current: string) => {
    for (const entry of await readdir(current, { withFileTypes: true }).catch(() => [])) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) await walk(path);
      else {
        const info = await stat(path);
        result[relative(dir, path)] = `${sha(await readFile(path))}:${info.mtimeMs}`;
      }
    }
  };
  await walk(dir);
  return result;
}

async function fixture(t: test.TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-design-systems-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const project = join(base, "project");
  await mkdir(join(project, "design"), { recursive: true });
  const store = withDesignSystems(createArtifactStore({ rootDir: join(base, "artifacts") }), async ({ taskId }) => taskId !== "stranger", () => 1_760_000_000_000);
  const scope = { taskId: "task-1", workspacePath: project };
  const system = join(project, "design/systems/acme");
  return { base, project, store, scope, system };
}

const outcome = (report: { items: Array<{ kind: string; name: string; outcome: string }> }, kind: string, name: string) =>
  report.items.find((item) => item.kind === kind && item.name === name)?.outcome;

test("import reports every item, keeps the original and is a no-op when repeated", async (t) => {
  const { base, store, scope, system } = await fixture(t);
  const archive = await systemZip(base, "v1");
  const archiveBefore = await tree(base).then((all) => all["v1.zip"]);
  const report = await store.importDesignSystem!({ ...scope, archivePath: archive });
  assert.equal(report.refused, undefined);
  assert.equal(report.systemId, "acme");
  assert.equal(report.archiveSha256Before, sha(await readFile(archive)));
  assert.equal(report.archiveSha256After, report.archiveSha256Before);
  assert.equal(outcome(report, "manifest", "design-system.json"), "added");
  assert.equal(outcome(report, "component", "button"), "added");
  assert.equal(outcome(report, "asset", "assets/logo.svg"), "added");
  assert.equal(outcome(report, "font", "Acme Sans"), "added");
  assert.equal(outcome(report, "font", "Remote Serif"), "network-unavailable");
  assert.equal(outcome(report, "asset", "assets/photo.png"), "unlicensed");
  assert.match(report.items.find((item) => item.name === "assets/photo.png")!.detail!, /unlicensed — not applied/);
  assert.equal(outcome(report, "entry", "README.txt"), "unsupported");
  assert.equal(report.items.find((item) => item.name === "Acme Sans")!.license, "OFL-1.1");
  assert.equal(report.items.find((item) => item.name === "button")!.license, "MIT");
  assert.equal(await readFile(join(system, "package/components/button.css"), "utf8"), BUTTON_CSS);
  assert.deepEqual(await readFile(join(system, "package/assets/photo.png")), PHOTO, "unlicensed files are imported");
  await assert.rejects(stat(join(system, "package/README.txt")), "undeclared files are not imported");
  assert.equal((await tree(base))["v1.zip"], archiveBefore, "the original archive is untouched");

  const before = await tree(system);
  const again = await store.importDesignSystem!({ ...scope, archivePath: archive });
  assert.equal(again.noop, true);
  assert.ok(again.items.filter((item) => item.kind !== "entry" && item.outcome !== "network-unavailable").every((item) => item.outcome === "unchanged" || item.outcome === "unlicensed"));
  assert.deepEqual(await tree(system), before, "an identical import writes nothing");
  assert.equal((await tree(base))["v1.zip"], archiveBefore);

  const listed = await store.listDesignSystems!(scope);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.reports.length, 1, "the report survives on disk");
  assert.equal(listed[0]!.reports[0]!.importId, report.importId);
});

test("a changed package never overwrites an edited destination", async (t) => {
  const { base, store, scope, system } = await fixture(t);
  await store.importDesignSystem!({ ...scope, archivePath: await systemZip(base, "v1") });
  const edited = ".ds-button { background: hotpink; }\n";
  await writeFile(join(system, "package/components/button.css"), edited);
  await unlink(join(system, "package/assets/logo.svg"));
  const v2Manifest = { ...MANIFEST, version: "1.1.0", tokens: { ...MANIFEST.tokens, "space.3": "12px" } };
  const v2Button = ".ds-button { background: var(--ds-color-primary); padding: var(--ds-space-2); }\n";
  const v2 = await systemZip(base, "v2", v2Manifest, v2Button);
  const report = await store.importDesignSystem!({ ...scope, archivePath: v2 });
  assert.equal(report.noop, false);
  assert.equal(outcome(report, "manifest", "design-system.json"), "updated");
  assert.equal(outcome(report, "component", "button"), "conflict");
  assert.equal(outcome(report, "asset", "assets/logo.svg"), "conflict", "a deleted destination is a user edit");
  assert.equal(outcome(report, "font", "Acme Sans"), "unchanged");
  assert.equal(await readFile(join(system, "package/components/button.css"), "utf8"), edited, "the edit is kept");
  await assert.rejects(stat(join(system, "package/assets/logo.svg")), "the deletion is kept");
  const review = report.items.find((item) => item.name === "button")!.reviewPath!;
  assert.equal(await readFile(join(system, review), "utf8"), v2Button, "the incoming copy is kept for review");
  assert.match(JSON.parse(await readFile(join(system, "package/design-system.json"), "utf8")).version, /1\.1\.0/);

  const before = await tree(system);
  const again = await store.importDesignSystem!({ ...scope, archivePath: v2 });
  assert.equal(again.noop, true, "a repeated import with an already reviewed conflict writes nothing");
  assert.equal(outcome(again, "component", "button"), "conflict");
  assert.deepEqual(await tree(system), before);
});

test("hostile entries are refused one by one and nothing leaves the library", async (t) => {
  const { base, project, store, scope, system } = await fixture(t);
  const manifest = { ...MANIFEST, assets: [{ path: "assets/logo.svg" }, { path: "assets/bomb.svg" }, { path: "assets/Dup.svg" }, { path: "assets/bad-crc.svg" }] };
  const archive = join(base, "hostile.zip");
  await writeFile(archive, buildZip([
    { name: "design-system.json", data: Buffer.from(JSON.stringify(manifest)) },
    { name: "components/button.css", data: Buffer.from(BUTTON_CSS), deflate: true },
    { name: "assets/logo.svg", data: Buffer.from(LOGO_SVG) },
    { name: "fonts/acme-sans.woff2", data: FONT },
    { name: "../escape.css", data: Buffer.from("escaped") },
    { name: "assets/../../escape2.css", data: Buffer.from("escaped") },
    { name: "/tmp/absolute.css", data: Buffer.from("absolute") },
    { name: "C:/windows.css", data: Buffer.from("drive") },
    { name: "assets\\back.css", data: Buffer.from("backslash") },
    { name: "assets/link.svg", data: Buffer.from("/etc/passwd"), mode: 0o120777 },
    { name: "assets/Dup.svg", data: Buffer.from(LOGO_SVG) },
    { name: "assets/dup.svg", data: Buffer.from(LOGO_SVG) },
    { name: "assets/bomb.svg", data: Buffer.alloc(4 * 1024 * 1024), deflate: true },
    { name: "assets/huge.svg", data: randomBytes(9 * 1024 * 1024) },
    { name: Buffer.from([0x61, 0x73, 0x73, 0x65, 0x74, 0x73, 0x2f, 0xff, 0xfe, 0x2e, 0x73, 0x76, 0x67]), data: Buffer.from(LOGO_SVG) },
    { name: "assets/bad-crc.svg", data: Buffer.from(LOGO_SVG), badCrc: true },
  ]));
  const projectBefore = await tree(project);
  const report = await store.importDesignSystem!({ ...scope, archivePath: archive });
  assert.equal(report.refused, undefined, "single bad entries do not refuse the archive");
  const refused = (name: string) => report.items.find((item) => item.name === name && item.outcome === "refused")?.detail;
  assert.equal(refused("../escape.css"), "path leaves the package");
  assert.equal(refused("assets/../../escape2.css"), "path leaves the package");
  assert.equal(refused("/tmp/absolute.css"), "absolute path");
  assert.equal(refused("C:/windows.css"), "drive letter");
  assert.equal(refused("assets\\back.css"), "backslash in name");
  assert.equal(refused("assets/link.svg"), "symbolic link");
  assert.match(refused("assets/Dup.svg")!, /differs only in case/);
  assert.match(refused("assets/dup.svg")!, /differs only in case/);
  assert.match(refused("assets/bomb.svg")!, /compression ratio/);
  assert.match(refused("assets/huge.svg")!, /larger than 8 MiB/);
  assert.match(report.items.find((item) => item.detail === "name is not valid UTF-8")!.name, /^\(name 0x/);
  assert.equal(outcome(report, "asset", "assets/bomb.svg"), "missing", "a refused entry is never used for its item");
  assert.equal(outcome(report, "asset", "assets/Dup.svg"), "missing");
  assert.equal(outcome(report, "asset", "assets/bad-crc.svg"), "refused");
  assert.equal(outcome(report, "asset", "assets/logo.svg"), "added");
  await assert.rejects(stat(join(base, "escape.css")));
  await assert.rejects(stat(join(project, "escape2.css")));
  await assert.rejects(stat("/tmp/absolute.css"));
  const after = await tree(project);
  const changed = Object.keys(after).filter((path) => after[path] !== projectBefore[path]);
  assert.ok(changed.length > 0 && changed.every((path) => path.startsWith("design/systems/acme/")), changed.join(", "));
  const libraryFiles = Object.keys(await tree(join(system, "package"))).sort();
  assert.deepEqual(libraryFiles, ["assets/logo.svg", "components/button.css", "design-system.json", "fonts/acme-sans.woff2"]);
});

test("whole-archive bounds and invalid manifests refuse without writing", async (t) => {
  const { base, project, store, scope } = await fixture(t);
  // About 67 MiB unpacked at a ratio under 200:1: over the 64 MiB total bound.
  const pattern = Buffer.alloc(7_500_000);
  for (let i = 0; i < pattern.length; i += 1) pattern[i] = Math.random() < 0.5 ? 0x41 : 0x42;
  const bomb = join(base, "total.zip");
  await writeFile(bomb, buildZip([
    { name: "design-system.json", data: Buffer.from(JSON.stringify(MANIFEST)) },
    ...Array.from({ length: 9 }, (_, i) => ({ name: `assets/p${i}.svg`, data: pattern, deflate: true })),
  ]));
  const report = await store.importDesignSystem!({ ...scope, archivePath: bomb });
  assert.match(report.refused ?? "", /unpacks to more than 64 MiB/);
  const injection = join(base, "inject.zip");
  await writeFile(injection, buildZip([
    { name: "design-system.json", data: Buffer.from(JSON.stringify({ ...MANIFEST, id: "../evil" })) },
  ]));
  assert.match((await store.importDesignSystem!({ ...scope, archivePath: injection })).refused ?? "", /not a valid design-system manifest/);
  await writeFile(join(base, "notzip.zip"), "plain text");
  assert.match((await store.importDesignSystem!({ ...scope, archivePath: join(base, "notzip.zip") })).refused ?? "", /not a ZIP archive/);
  await assert.rejects(stat(join(project, "design/systems")), "nothing was written");
  await assert.rejects(store.importDesignSystem!({ ...scope, taskId: "stranger", archivePath: bomb }), /does not belong/);
});

test("unsafe tokens and stylesheets that load resources are refused per item", async (t) => {
  const { base, store, scope } = await fixture(t);
  const manifest = { ...MANIFEST, tokens: { ok: "4px", "leak": "url(https://x.invalid/a.png)", "break": "red; } body { color: red" } };
  const report = await store.importDesignSystem!({ ...scope, archivePath: await systemZip(base, "tokens", manifest, "@import url('https://x.invalid/a.css');\n") });
  assert.equal(outcome(report, "token", "leak"), "refused");
  assert.equal(outcome(report, "token", "break"), "refused");
  assert.equal(outcome(report, "token", "ok"), "added");
  assert.equal(outcome(report, "component", "button"), "refused");
});

test("a package without a licence imports its items as unlicensed and versions none of them", async (t) => {
  const { base, store, scope, system } = await fixture(t);
  const unlicensed: Partial<typeof MANIFEST> = { ...MANIFEST };
  delete unlicensed.license;
  const report = await store.importDesignSystem!({ ...scope, archivePath: await systemZip(base, "nolicense", unlicensed) });
  for (const name of Object.keys(MANIFEST.tokens)) assert.equal(outcome(report, "token", name), "unlicensed", name);
  assert.equal(outcome(report, "component", "button"), "unlicensed");
  assert.equal(outcome(report, "font", "Acme Sans"), "added", "the font keeps its own licence");
  const [summary] = await store.listDesignSystems!(scope);
  const token = summary!.resources.find((resource) => resource.kind === "token" && resource.name === "color.primary")!;
  assert.deepEqual(token, { kind: "token", name: "color.primary", license: null, selectable: false, reason: "unlicensed — not applied" });
  await assert.rejects(
    store.createDesignSystemVersion!({ ...scope, systemId: "acme", selection: { tokens: ["color.primary"], components: ["button"], assets: [], fonts: [] } }),
    (error: Error) => /token color\.primary: unlicensed — not applied/.test(error.message) && /component button: unlicensed — not applied/.test(error.message),
  );
  await assert.rejects(stat(join(system, "versions")), "nothing was written");
  const fontOnly = await store.createDesignSystemVersion!({ ...scope, systemId: "acme", selection: { tokens: [], components: [], assets: [], fonts: ["Acme Sans"] } });
  assert.equal(fontOnly.record.files[0]!.license, "OFL-1.1");
  assert.deepEqual(fontOnly.record.tokens, {});
});

test("versions are licensed, immutable and applied to two artifacts", async (t) => {
  const { base, project, store, scope, system } = await fixture(t);
  await store.importDesignSystem!({ ...scope, archivePath: await systemZip(base, "v1") });
  await writeFile(join(system, "package/components/button.css"), `${BUTTON_CSS}.ds-button:hover { opacity: 0.9; }\n`);
  const selection = { tokens: ["color.primary", "radius.card"], components: ["button"], assets: ["assets/logo.svg"], fonts: ["Acme Sans"] };
  await assert.rejects(
    store.createDesignSystemVersion!({ ...scope, systemId: "acme", selection: { ...selection, assets: ["assets/logo.svg", "assets/photo.png"], fonts: ["Acme Sans", "Remote Serif"] } }),
    (error: Error) => /asset assets\/photo\.png: unlicensed — not applied/.test(error.message) && /font Remote Serif: network-only font/.test(error.message),
  );
  await assert.rejects(stat(join(system, "versions/1.0.0")), "a refused version writes nothing");
  const { record, created } = await store.createDesignSystemVersion!({ ...scope, systemId: "acme", selection });
  assert.equal(created, true);
  assert.equal(record.version, "1.0.0");
  const button = record.files.find((file) => file.kind === "component")!;
  assert.equal(button.license, "MIT");
  assert.equal(button.editedAfterImport, true);
  assert.equal(record.files.find((file) => file.kind === "font")!.license, "OFL-1.1");
  assert.equal(record.files.find((file) => file.kind === "asset")!.editedAfterImport, false);
  assert.ok(record.files.every((file) => file.archiveSha256 && file.importId));
  const tokensCss = await readFile(join(system, "versions/1.0.0/tokens.css"), "utf8");
  assert.match(tokensCss, /--ds-color-primary: #0a7d4f;/);
  assert.match(tokensCss, /@font-face \{ font-family: "Acme Sans"; src: url\("fonts\/acme-sans\.woff2"\) format\("woff2"\)/);
  assert.doesNotMatch(tokensCss, /https?:|space-2/);
  assert.equal((await store.createDesignSystemVersion!({ ...scope, systemId: "acme", selection })).created, false);
  await assert.rejects(store.createDesignSystemVersion!({ ...scope, systemId: "acme", selection: { ...selection, tokens: ["space.2"] } }), /already exists with different content/);

  const pages = [join(project, "design/prototype-1.html"), join(project, "design/prototype-2.html")];
  for (const page of pages) await writeFile(page, `<!doctype html><html><head><title>${page}</title></head><body><button class="ds-button">Go</button></body></html>`);
  const applied = [];
  for (const page of pages) applied.push(await store.applyDesignSystem!({ ...scope, artifactPath: page, systemId: "acme", version: "1.0.0" }));
  const expected = new Map([["tokens.css", sha(tokensCss)], ...record.files.map((file) => [file.path, file.sha256] as const)]);
  for (const result of applied) {
    assert.equal(result.created, true);
    const content = await store.readVersion({ taskId: "task-1", artifactId: result.artifact.artifactId, versionHash: result.version.hash });
    const files = new Map(content.files.map((file) => [file.path, sha(Buffer.from(file.dataBase64, "base64"))]));
    for (const [path, digest] of expected) assert.equal(files.get(`design-systems/acme@1.0.0/${path}`), digest, `${path} is in the captured version`);
    const html = Buffer.from(content.files.find((file) => file.path === content.entry)!.dataBase64, "base64").toString("utf8");
    assert.match(html, /data-orvlet-design-system="acme@1.0.0"/);
  }
  const again = await store.applyDesignSystem!({ ...scope, artifactPath: pages[0]!, systemId: "acme", version: "1.0.0" });
  assert.equal(again.changed, false);
  assert.equal(again.created, false);
  await writeFile(join(project, "design/design-systems/acme@1.0.0/tokens.css"), ":root { --mine: 1; }");
  await assert.rejects(store.applyDesignSystem!({ ...scope, artifactPath: pages[1]!, systemId: "acme", version: "1.0.0" }), /was edited next to the page/);
  assert.equal(await readFile(join(project, "design/design-systems/acme@1.0.0/tokens.css"), "utf8"), ":root { --mine: 1; }");
  await writeFile(join(system, "versions/1.0.0/tokens.css"), "tampered");
  await assert.rejects(store.applyDesignSystem!({ ...scope, artifactPath: pages[1]!, systemId: "acme", version: "1.0.0" }), /was changed on disk/);
});
