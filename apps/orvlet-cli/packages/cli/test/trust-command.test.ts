// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/trust-command.test.ts
// `orvlet trust` (specs/headless-cli.md) in an isolated HOME: the same folder-trust.json the app
// writes, recorded by real path with source "cli", a confirmation on a terminal, --yes for
// scripts, --revoke, --list, and a corrupt file never rewritten.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { isFolderTrustedForAutomation, parseFolderTrustText } from "@orvlet/shared/folder-trust";
import { folderTrustFilePath, isLanguageServerFolderTrusted } from "@orvlet/shared/language-servers-node";
import { LSP_UNTRUSTED_MESSAGE } from "../../adapters/src/lsp/pool.ts";
import { isLightCommandInvocation } from "../src/mcp-serve/invocation.ts";
import { runTrustCommand } from "../src/trust-command.ts";

function capture() {
  let value = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      value += chunk.toString();
      callback();
    },
  });
  return { stream, text: () => value };
}

async function withHome(run: (ctx: { home: string; project: string; link: string }) => Promise<void>): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-trust-cli-")));
  const home = join(base, "home");
  const project = join(base, "project");
  const link = join(base, "project-link");
  await mkdir(home, { recursive: true });
  await mkdir(project, { recursive: true });
  await symlink(project, link);
  try {
    await run({ home, project, link });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

async function trust(argv: string[], options: { home: string; cwd: string; tty?: boolean; answer?: string }) {
  const stdout = capture();
  const stderr = capture();
  const stdin = new PassThrough() as PassThrough & { isTTY?: boolean };
  stdin.isTTY = options.tty === true;
  if (options.answer !== undefined) stdin.end(`${options.answer}\n`);
  else stdin.end();
  const code = await runTrustCommand({
    argv,
    stdin,
    stdout: stdout.stream,
    stderr: stderr.stream,
    env: { HOME: options.home },
    cwd: options.cwd,
    now: () => 1_000,
  });
  return { code, out: stdout.text(), err: stderr.text() };
}

const readTrust = async (home: string) => JSON.parse(await readFile(folderTrustFilePath({ HOME: home }), "utf8"));

test("trust is a light command and needs --yes without a terminal", async () => {
  assert.equal(isLightCommandInvocation(["trust", "--list"]), true);
  await withHome(async ({ home, project }) => {
    const refused = await trust([], { home, cwd: project });
    assert.equal(refused.code, 1);
    assert.match(refused.err, /Pass --yes to trust without a prompt/u);
    assert.match(refused.out, /language servers/u, "what trust unlocks is shown first");
    await assert.rejects(readFile(folderTrustFilePath({ HOME: home })), /ENOENT/u, "nothing was written");
  });
});

test("--yes records the folder's real path with source cli, mode 0600, keeping other entries", async () => {
  await withHome(async ({ home, project, link }) => {
    await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
    await writeFile(
      folderTrustFilePath({ HOME: home }),
      JSON.stringify({ version: 1, migrated: true, folders: { "/other": { decision: "untrusted", decidedAt: 5, source: "future-source" } } }),
    );
    const result = await trust(["--yes"], { home, cwd: link });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, new RegExp(`Folder: ${project}`, "u"), "the real path is shown");
    assert.match(result.out, /does not approve agent commands/u);
    const file = await readTrust(home);
    assert.equal(file.migrated, true);
    assert.deepEqual(file.folders[project], { decision: "trusted", decidedAt: 1_000, source: "cli" });
    assert.deepEqual(file.folders["/other"], { decision: "untrusted", decidedAt: 5, source: "future-source" }, "an unknown entry is kept");
    assert.equal((await stat(folderTrustFilePath({ HOME: home }))).mode & 0o777, 0o600);
    // Language servers accept it, by the real path and through the link.
    const trustFilePath = folderTrustFilePath({ HOME: home });
    assert.equal(await isLanguageServerFolderTrusted({ trustFilePath, workspacePath: project }), true);
    assert.equal(await isLanguageServerFolderTrusted({ trustFilePath, workspacePath: link }), true);
  });
});

test("on a terminal it asks; only y or yes records", async () => {
  await withHome(async ({ home, project }) => {
    const declined = await trust([project], { home, cwd: "/", tty: true, answer: "n" });
    assert.equal(declined.code, 1);
    assert.match(declined.out, /Trust this folder\? \[y\/N\]/u);
    assert.match(declined.out, /Nothing was changed/u);
    await assert.rejects(readFile(folderTrustFilePath({ HOME: home })), /ENOENT/u);
    const accepted = await trust([project], { home, cwd: "/", tty: true, answer: "yes" });
    assert.equal(accepted.code, 0);
    assert.equal((await readTrust(home)).folders[project].decision, "trusted");
  });
});

test("--revoke records untrusted; --list shows entries; a missing folder is refused", async () => {
  await withHome(async ({ home, project }) => {
    assert.equal((await trust(["--yes", project], { home, cwd: "/" })).code, 0);
    const revoked = await trust(["--revoke"], { home, cwd: project });
    assert.equal(revoked.code, 0);
    assert.match(revoked.out, /No longer trusted/u);
    assert.deepEqual((await readTrust(home)).folders[project], { decision: "untrusted", decidedAt: 1_000, source: "cli" });
    const listed = await trust(["--list"], { home, cwd: "/" });
    assert.equal(listed.code, 0);
    assert.match(listed.out, new RegExp(`untrusted\\s+${project}\\s+\\(cli, 1970-01-01T00:00:01.000Z\\)`, "u"));
    assert.doesNotMatch(listed.out, /not migrated/u, "an unmigrated file no longer opens any gate");
    const json = JSON.parse((await trust(["--list", "--json"], { home, cwd: "/" })).out) as { folders: Record<string, { decision: string }> };
    assert.equal(json.folders[project]?.decision, "untrusted");
    const missing = await trust(["--yes", join(project, "nope")], { home, cwd: "/" });
    assert.equal(missing.code, 1);
    assert.match(missing.err, /is not an existing folder/u);
  });
});

test("a corrupt trust file is never rewritten", async () => {
  await withHome(async ({ home, project }) => {
    await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
    await writeFile(folderTrustFilePath({ HOME: home }), "{ corrupt");
    const result = await trust(["--yes", project], { home, cwd: "/" });
    assert.equal(result.code, 1);
    assert.match(result.err, /did not change it/u);
    assert.equal(await readFile(folderTrustFilePath({ HOME: home }), "utf8"), "{ corrupt");
  });
});

test("the lsp_* untrusted message names orvlet trust and the app's action", () => {
  assert.match(LSP_UNTRUSTED_MESSAGE, /run `orvlet trust` in the folder/u);
  assert.match(LSP_UNTRUSTED_MESSAGE, /Trust this folder and start language servers/u);
});

test("a CLI-only install is untrusted until `orvlet trust`, which needs no desktop migration", async () => {
  // specs/project-config-trust.md: folder trust fails closed without the desktop's `migrated` flag.
  await withHome(async ({ home, project, link }) => {
    const trustFilePath = folderTrustFilePath({ HOME: home });
    const gate = async (key: string) => {
      let text: string;
      try {
        text = await readFile(trustFilePath, "utf8");
      } catch {
        return isFolderTrustedForAutomation({ file: null, key });
      }
      const parsed = parseFolderTrustText(text);
      return isFolderTrustedForAutomation(parsed.ok ? { file: parsed.file, key } : { file: null, readError: true, key });
    };
    assert.equal(await gate(project), false, "no trust file: untrusted");
    const result = await trust(["--yes"], { home, cwd: link });
    assert.equal(result.code, 0, result.err);
    assert.equal((await readTrust(home)).migrated, undefined, "the CLI does not mark the desktop migration");
    assert.equal(await gate(project), true, "trusted by the explicit decision");
    assert.equal(await gate(join(project, "..", "other")), false, "other folders stay untrusted");
  });
});
