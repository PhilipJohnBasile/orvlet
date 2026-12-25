// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/remoteFilesUi.test.ts
// Remote Files entry point and display helpers (specs/remote-files.md): the command palette opens
// the view, and endpoint summaries show the jump route.
import assert from "node:assert/strict";
import test from "node:test";
import { createQuickPickCommands } from "../src/quickpick/quickPickCommands.js";
import enUS from "../src/i18n/locales/en-US.js";
import { describeEndpoint, formatBytes, parentPath, passwordPromptText, switchDraftKind } from "../src/remote-files/remoteFilesUi.js";

const noop = () => {};

test("the command palette offers Open Remote Files when the handler is available", () => {
  let opened = 0;
  const base = {
    allowOpenWorkspace: true,
    isSidebarVisible: true,
    themeTarget: "dark" as const,
    shortcuts: {},
    handlers: {
      createTask: noop,
      openWorkspace: noop,
      openSettings: noop,
      openSkillsSettings: noop,
      openMcpSettings: noop,
      switchTheme: noop,
      openFeedback: noop,
      exportLogs: noop,
      openProductDocs: noop,
      toggleSidebar: noop,
      toggleTerminal: noop,
      togglePreview: noop,
      openTerminalTab: noop,
      openBrowserTab: noop,
      openReviewTab: noop,
    },
  };
  const withoutHandler = createQuickPickCommands(base as never);
  assert.equal(withoutHandler.some((command) => command.id === "open-remote-files"), false);
  const commands = createQuickPickCommands({ ...base, handlers: { ...base.handlers, openRemoteFiles: () => (opened += 1) } } as never);
  const command = commands.find((item) => item.id === "open-remote-files");
  assert.ok(command);
  assert.equal((enUS as Record<string, string>)[command.titleId], "Open Remote Files");
  assert.ok(command.keywords.includes("sftp") && command.keywords.includes("webdav") && command.keywords.includes("s3") && command.keywords.includes("ftp") && command.keywords.includes("tunnel"));
  command.run();
  assert.equal(opened, 1);
});

test("endpoint summaries and small formatters", () => {
  assert.equal(
    describeEndpoint({ id: "a", name: "x", kind: "sftp", host: "h", port: 2200, username: "me", jumpHosts: "ops@bastion", createdAt: 0 }),
    "SFTP · me@h:2200 via ops@bastion",
  );
  assert.equal(describeEndpoint({ id: "b", name: "y", kind: "webdav", url: "https://nas/dav/", createdAt: 0 }), "WebDAV · https://nas/dav/");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(parentPath("/a/b/"), "/a");
  assert.equal(parentPath("/a"), "/");
});

test("S3 and FTP endpoints: summaries, default ports and the connect prompt", () => {
  const s3 = { id: "c", name: "Team", kind: "s3" as const, url: "https://s3.example.com", bucket: "team-files", username: "AKID", createdAt: 0 };
  assert.equal(describeEndpoint(s3), "S3 · team-files at https://s3.example.com");
  assert.equal(describeEndpoint({ id: "d", name: "NAS", kind: "ftp", host: "192.168.1.20", createdAt: 0 }), "FTP · anonymous@192.168.1.20");
  assert.equal(describeEndpoint({ id: "e", name: "NAS", kind: "ftp", host: "nas.local", port: 2121, username: "me", createdAt: 0 }), "FTP · me@nas.local:2121");
  assert.equal(switchDraftKind({ kind: "sftp", port: 22 }, "ftp").port, 21, "the SFTP default port becomes the FTP default");
  assert.equal(switchDraftKind({ kind: "sftp", port: 2222 }, "ftp").port, 2222, "a typed port is kept");
  assert.equal("port" in switchDraftKind({ kind: "ftp", port: 21 }, "s3"), false, "S3 has no port");
  assert.equal(passwordPromptText(s3), "Secret access key for Team.");
  assert.match(passwordPromptText({ ...s3, kind: "sftp" }), /SSH agent/u);
});
