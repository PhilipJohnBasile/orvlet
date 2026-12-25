// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/native-ripgrep.row2834.test.ts
// Row 2834 exercises the Host-selected search command, the signed helper and the JS fallback.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { resolveFirstPartyNativeSearchBinary, resolveNativeRipgrepBinary } from "../src/fs/native-ripgrep.ts";
import { searchTextWithRipgrep } from "../src/fs/text-search.ts";

const nativeBinary = process.env.ORVLET_RG_BINARY ?? spawnSync("which", ["rg"], { encoding: "utf8" }).stdout.trim();
const root = mkdtempSync(join(tmpdir(), "orvlet-rg-"));
after(() => rmSync(root, { recursive: true, force: true }));
mkdirSync(join(root, "src/deep"), { recursive: true });
mkdirSync(join(root, ".git"), { recursive: true });
writeFileSync(join(root, "src/a.ts"), "export const alpha = 1;\n// TODO fix alpha\nfunction FooService() {}\n");
writeFileSync(join(root, "src/deep/b.ts"), "const beta = 2;\nfunction BarService() {}\n// todo later\n");
writeFileSync(join(root, "notes.md"), "alpha notes\nmulti\nline TODO\n");
writeFileSync(join(root, ".git/config"), "alpha in git is excluded\n");
writeFileSync(join(root, ".gitignore"), "ignored.txt\n");
writeFileSync(join(root, "ignored.txt"), "alpha ignored\n");

async function withBinary<T>(value: string | undefined, work: () => Promise<T>): Promise<T> {
  const previous = process.env.ORVLET_RG_BINARY;
  if (value === undefined) delete process.env.ORVLET_RG_BINARY;
  else process.env.ORVLET_RG_BINARY = value;
  try {
    return await work();
  } finally {
    if (previous === undefined) delete process.env.ORVLET_RG_BINARY;
    else process.env.ORVLET_RG_BINARY = previous;
  }
}

const requests = [
  { path: root, pattern: "alpha", outputMode: "files_with_matches" as const },
  { path: root, pattern: "alpha", outputMode: "content" as const },
  { path: root, pattern: "\\w+Service", outputMode: "content" as const, glob: "*.ts" },
  { path: root, pattern: "todo", outputMode: "count" as const, ignoreCase: true },
  { path: root, pattern: "multi\\nline", outputMode: "content" as const, multiline: true },
  { path: root, pattern: "no-such-text-anywhere", outputMode: "files_with_matches" as const },
];

test("a usable ORVLET_RG_BINARY is resolved; a relative, missing or non-executable one is not", () => {
  assert.equal(resolveNativeRipgrepBinary({}), undefined);
  assert.equal(resolveNativeRipgrepBinary({ ORVLET_RG_BINARY: "rg" }), undefined);
  assert.equal(resolveNativeRipgrepBinary({ ORVLET_RG_BINARY: "/no/such/rg" }), undefined);
  assert.equal(resolveNativeRipgrepBinary({ ORVLET_RG_BINARY: root }), undefined, "a directory is not a binary");
  if (nativeBinary) assert.equal(resolveNativeRipgrepBinary({ ORVLET_RG_BINARY: nativeBinary, ORVLET_NATIVE_RIPGREP: "off" }), undefined, "the comparison switch disables native search");
  assert.equal(resolveNativeRipgrepBinary({ ORVLET_RG_BINARY: join(root, "notes.md") }), undefined, "not executable");
});

test("Host and default search paths give identical results for every output mode", { skip: !nativeBinary }, async () => {
  for (const request of requests) {
    const defaultSearch = await withBinary(undefined, () => searchTextWithRipgrep(request));
    const native = await withBinary(nativeBinary, () => searchTextWithRipgrep(request));
    const strip = (result: typeof defaultSearch) => ({ ...result, durationMs: undefined, elapsedMs: undefined });
    const sortedFiles = (result: typeof defaultSearch) => ({ ...strip(result), files: [...(result.files ?? [])].sort() });
    assert.deepEqual(sortedFiles(native), sortedFiles(defaultSearch), `identical for ${JSON.stringify(request.pattern)} ${request.outputMode}`);
  }
});

test("a binary that cannot start falls back to the built-in search", async () => {
  const notABinary = join(root, "fake-rg");
  writeFileSync(notABinary, "not an executable\n", { mode: 0o755 });
  const result = await withBinary(notABinary, () => searchTextWithRipgrep({ path: root, pattern: "alpha", outputMode: "files_with_matches" }));
  assert.ok((result.files ?? []).length >= 2, "the search still found the files");
});

test("the packaged agent uses only its own executable, and respects opt-out and missing or linked resources", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "orvlet-helper-selection-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const resources = join(workspace, "Orvlet.app/Contents/Resources");
  const entry = join(resources, "orvlet/orvlet.cjs");
  const directory = join(resources, "tools/orvlet-search");
  const binary = join(directory, "orvlet-search");
  const decoyDir = join(workspace, "packages/desktop/native/orvlet-search");
  const decoy = join(decoyDir, "orvlet-search");
  await mkdir(decoyDir, { recursive: true });
  await writeFile(decoy, "workspace executable", { mode: 0o755 });
  await mkdir(directory, { recursive: true });
  const original = process.cwd();
  process.chdir(workspace);
  try {
    const find = () => resolveFirstPartyNativeSearchBinary({}, "darwin", entry);
    assert.equal(await find(), undefined, "a workspace binary never replaces a missing app resource");
    await writeFile(binary, "executable", { mode: 0o755 });
    assert.equal(await find(), binary);
    assert.equal(await resolveFirstPartyNativeSearchBinary({ ORVLET_NATIVE_RIPGREP: " Off " }, "darwin", entry), undefined);
    assert.equal(await resolveFirstPartyNativeSearchBinary({}, "linux", entry), undefined);
    assert.equal(await resolveFirstPartyNativeSearchBinary({}, "darwin", join(workspace, "orvlet.cjs")), undefined);
    await chmod(binary, 0o600);
    assert.equal(await find(), undefined);
    await rm(binary);
    await symlink(decoy, binary);
    assert.equal(await find(), undefined);
    await rm(directory, { recursive: true });
    await symlink(decoyDir, directory, "dir");
    assert.equal(await find(), undefined);
  } finally {
    process.chdir(original);
  }
});

test("staged and source adapters use the current target's bundled tools", async (t) => {
  const repo = await mkdtemp(join(tmpdir(), "orvlet-helper-checkout-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const tools = join(repo, "packages/desktop/bundled-tools/darwin-arm64");
  const directory = join(tools, "orvlet-search");
  const binary = join(directory, "orvlet-search");
  const entries = [
    "packages/desktop/bundled-agents/darwin-arm64/orvlet/orvlet.cjs",
    "apps/orvlet-cli/packages/adapters/src/fs/native-ripgrep.ts",
    "apps/orvlet-cli/packages/adapters/dist/fs/native-ripgrep.js",
  ];
  await mkdir(directory, { recursive: true });
  await writeFile(binary, "helper", { mode: 0o755 });
  for (const entry of entries) {
    assert.equal(await resolveFirstPartyNativeSearchBinary({}, "darwin", join(repo, entry)), binary);
  }
  const foreign = join(repo, "packages/desktop/bundled-agents/darwin-x64/orvlet/orvlet.cjs");
  assert.equal(await resolveFirstPartyNativeSearchBinary({}, "darwin", foreign), undefined);
  const previous = join(repo, "previous");
  await rename(tools, previous);
  await symlink(previous, tools, "dir");
  for (const entry of entries) {
    assert.equal(await resolveFirstPartyNativeSearchBinary({}, "darwin", join(repo, entry)), undefined);
  }
});
