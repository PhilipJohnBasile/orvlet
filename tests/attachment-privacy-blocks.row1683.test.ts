// Run with: pnpm exec tsx --test tests/attachment-privacy-blocks.row1683.test.ts
// Row 1683 (specs/attachment-privacy-blocks.md): EPERM on macOS is a privacy block, the probe
// names the location through an injected file-system double, a readable file is unchanged, and
// the agent's file-system error says blocked rather than missing.
import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyAttachmentAccessError,
  describePrivacyProtectedLocation,
  MACOS_PRIVACY_FILES_AND_FOLDERS_URL,
  privacyBlockedNotice,
  privacyBlockedReadMessage,
} from "../packages/shared/src/attachment-privacy.ts";
import {
  nodeAttachmentAccessFs,
  probeAttachmentAccess,
  resolveAttachmentAccessFs,
  type AttachmentAccessFs,
} from "../packages/desktop/src/main/attachmentAccessProbe.ts";
import {
  setFileSystemErrorPlatformForTests,
  toFileSystemError,
} from "../apps/orvlet-cli/packages/adapters/src/fs/fs-errors.ts";

const HOME = "/Users/tester";

function nodeError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: test`), { code });
}

test("EPERM is a privacy block only on macOS; EACCES, ENOENT and others keep their meaning", () => {
  assert.equal(classifyAttachmentAccessError("EPERM", "darwin"), "privacy-blocked");
  assert.equal(classifyAttachmentAccessError("EPERM", "linux"), "permission-denied");
  assert.equal(classifyAttachmentAccessError("EACCES", "darwin"), "permission-denied");
  assert.equal(classifyAttachmentAccessError("ENOENT", "darwin"), "missing");
  assert.equal(classifyAttachmentAccessError("EIO", "darwin"), "unreadable");
  assert.match(MACOS_PRIVACY_FILES_AND_FOLDERS_URL, /^x-apple\.systempreferences:com\.apple\.preference\.security\?Privacy_FilesAndFolders$/u);
});

test("the notice names protected home folders, volumes and other parents", () => {
  assert.equal(describePrivacyProtectedLocation(`${HOME}/Desktop/plan.pdf`, HOME), "Desktop");
  assert.equal(describePrivacyProtectedLocation(`${HOME}/Library/Mobile Documents/com~apple~CloudDocs/a.txt`, HOME), "iCloud Drive");
  assert.equal(describePrivacyProtectedLocation("/Volumes/Backup/x/y.mov", HOME), "the volume “Backup”");
  assert.equal(describePrivacyProtectedLocation(`${HOME}/Work/notes/a.md`, HOME), "~/Work/notes");
  assert.equal(describePrivacyProtectedLocation("/opt/data/a.csv", HOME), "/opt/data");
});

function fsDouble(blocked: ReadonlySet<string>): AttachmentAccessFs & { opened: string[] } {
  const opened: string[] = [];
  const handle = { close: async () => {} };
  return {
    opened,
    async stat(path) {
      if (path.endsWith("missing.txt")) throw nodeError("ENOENT");
      return { isDirectory: () => !path.includes(".") };
    },
    async openForRead(path) {
      if ([...blocked].some((root) => path.startsWith(root))) throw nodeError("EPERM");
      opened.push(path);
      return handle;
    },
    async openDirectory(path) {
      if ([...blocked].some((root) => path.startsWith(root))) throw nodeError("EPERM");
      opened.push(path);
      return handle;
    },
  };
}

test("a privacy-blocked folder is reported with its location while a normal file attaches unchanged", async () => {
  const fs = fsDouble(new Set([`${HOME}/Desktop`]));
  const probes = await probeAttachmentAccess(
    [`${HOME}/Desktop/Screens`, `${HOME}/Desktop/plan.pdf`, `${HOME}/Work/readme.md`, `${HOME}/Work/missing.txt`, "relative.txt", 7],
    { fs, platform: "darwin", home: HOME },
  );
  assert.deepEqual(probes, [
    { path: `${HOME}/Desktop/Screens`, status: "privacy-blocked", location: "Desktop" },
    { path: `${HOME}/Desktop/plan.pdf`, status: "privacy-blocked", location: "Desktop" },
    { path: `${HOME}/Work/readme.md`, status: "readable" },
    { path: `${HOME}/Work/missing.txt`, status: "missing" },
  ]);
  assert.deepEqual(fs.opened, [`${HOME}/Work/readme.md`]);
  assert.deepEqual(privacyBlockedNotice(probes), {
    locations: ["Desktop"],
    paths: [`${HOME}/Desktop/Screens`, `${HOME}/Desktop/plan.pdf`],
  });
  assert.equal(privacyBlockedNotice(probes.filter((probe) => probe.status !== "privacy-blocked")), null);
});

test("the unpackaged test double refuses only its folder; a packaged app ignores it", async () => {
  const env = { ORVLET_TEST_PRIVACY_BLOCKED_PREFIX: "/tmp/orvlet-blocked" };
  assert.equal(resolveAttachmentAccessFs({ isPackaged: true, env }), nodeAttachmentAccessFs);
  assert.equal(resolveAttachmentAccessFs({ isPackaged: false, env: {} }), nodeAttachmentAccessFs);
  const fs = resolveAttachmentAccessFs({ isPackaged: false, env });
  const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected;
  await assert.rejects(fs.openForRead("/tmp/orvlet-blocked/a.txt"), code("EPERM"));
  await assert.rejects(fs.openDirectory("/tmp/orvlet-blocked"), code("EPERM"));
  await assert.rejects(fs.openForRead("/tmp/orvlet-blocked-other/a.txt"), code("ENOENT"));
});

test("the agent's file-system error says blocked for EPERM on macOS, not missing", (t) => {
  t.after(() => setFileSystemErrorPlatformForTests(null));
  setFileSystemErrorPlatformForTests("darwin");
  const blocked = toFileSystemError(nodeError("EPERM"), `${HOME}/Desktop/plan.pdf`) as Error & { code?: string };
  assert.equal(blocked.code, "permission_denied");
  assert.equal(blocked.message, privacyBlockedReadMessage(`${HOME}/Desktop/plan.pdf`));
  assert.match(blocked.message, /^Blocked by macOS privacy protection: .*do not treat the file as missing\.$/u);
  const denied = toFileSystemError(nodeError("EACCES"), "/etc/secret") as Error & { code?: string };
  assert.equal(denied.message, "Permission denied for path: /etc/secret");
  const missing = toFileSystemError(nodeError("ENOENT"), "/tmp/nope") as Error & { code?: string };
  assert.equal(missing.code, "not_found");
  setFileSystemErrorPlatformForTests("linux");
  assert.equal(toFileSystemError(nodeError("EPERM"), "/x").message, "Permission denied for path: /x");
});
