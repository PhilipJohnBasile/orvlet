// Round 7 regression tests for row 1757 (specs/account-connectors.md, specs/proactive-watcher.md):
// 1. P1: Durable (account settings, secret) transition fence & secretBinding fail-closed across
//    injected write failure and real SIGKILL child crash between writes, with zero sends to old servers.
// 2. P2: Cold OAuth refresh-token rotation propagates coherent (account, secret) pair so provenance.revision
//    matches summariesFor and proactiveWatcherService retains valid Gmail + Drive items.
// 3. P2: Unexpected HTTP 201/202/204 responses on Gmail messages.send mark outcomeUncertain: true,
//    persist dispatch.state = "uncertain", keep the retry barrier, and prevent duplicate re-send.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer, type Socket } from "node:net";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  commitTeamBoardEvents,
  readTeamBoard,
  teamBoardDir,
  teamBoardWorkspaceKey,
} from "@orvlet/shared/team-board-node";
import {
  accountSecretTransitionConflictMessage,
  computeAccountSecretBinding,
} from "@orvlet/shared/node";
import {
  emptyProactiveWatcherFile,
  type ProactiveWatcherFile,
} from "@orvlet/shared/proactive-watcher";
import { createAccountConnectorsHost as createDesktopAccountHost } from "../../desktop/src/host/accountConnectorsHost.ts";
import { createAccountConnectorsHost as createOAuthAccountHost } from "../src/account-connectors/accountConnectorsHost.ts";
import { createAccountConnectorsService as createOAuthAccountService } from "../src/account-connectors/accountConnectorsService.ts";
import { createGoogleClient as createServicesGoogleClient } from "../src/account-connectors/googleClient.ts";
import { AccountConnectorError as ServicesAccountConnectorError } from "../src/account-connectors/accountErrors.ts";
import { createAccountSecretStore } from "../src/account-connectors/accountSecrets.ts";
import { createAccountStore } from "../src/account-connectors/accountStore.ts";
import { createCredentialCipherProvider } from "../src/credential/providers/credentialCipherProvider.ts";
import { createProactiveWatcherAccountSource } from "../src/proactive-watcher/proactiveWatcherAccountSource.ts";
import { executeProactiveWatcherAction } from "../src/proactive-watcher/proactiveWatcherActionExecutor.ts";
import { deliverProactiveWatcherBrief } from "../src/proactive-watcher/proactiveWatcherDelivery.js";
import { createProactiveWatcherService } from "../src/proactive-watcher/proactiveWatcherService.js";
import { startTestImapServer } from "../../../tests/support/testImapServer.ts";
import { completeSignInInBrowser, startTestOAuthServices } from "../../../tests/support/testOAuthServices.ts";

const TEST_BASE_ENV = "ORVLET_ACCOUNT_CONNECTORS_TEST_API_BASE_URL";
const MAIL_USER = "me@fixture.test";
const OLD_PASSWORD = "old-mail-password-r7";
const NEW_PASSWORD = "new-mail-password-r7";
const GOOGLE_CLIENT = "1757-r7-fixture.apps.googleusercontent.com";
const GOOGLE_SECRET = "GOCSPX-r7-secret-value-1757";
const MS_CLIENT = "11111111-2222-3333-4444-555555555555";
const SLACK_CHANNEL = "C0ROUND7001";

const at = (hour: number, minute = 0, day = 29) => new Date(2026, 9, day, hour, minute).getTime();

function agentParams(workspacePath: string, account: string, call: Record<string, unknown>) {
  return {
    requestId: `req-r7-${Math.random().toString(36).slice(2, 10)}`,
    sessionId: "session-r7",
    workspace: { workspacePath, workspaceKey: workspacePath },
    account,
    call,
  } as Parameters<ReturnType<typeof createDesktopAccountHost>["handleAgentRequest"]>[0];
}

async function createRoomBoard(dataRoot: string, workspacePath: string, clock: number) {
  const workspace = { workspacePath };
  const dir = teamBoardDir(dataRoot, workspace);
  await commitTeamBoardEvents(
    dir,
    { name: "user" },
    [{ type: "room.created", room: { id: "room_briefs", slug: "briefs", title: "Briefs" } }],
    () => clock,
    teamBoardWorkspaceKey(workspace),
  );
  return dir;
}

/** Loopback SMTP spy that counts raw TCP connections, AUTH attempts (with presented password), and messages. */
async function startSpySmtpServer() {
  let connections = 0;
  const authPasswords: string[] = [];
  const messages: Array<{ from: string; to: string[]; data: string }> = [];
  const sockets = new Set<Socket>();
  const server = createTcpServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    let buffer = "";
    let envelope: { from: string; to: string[] } | null = null;
    let data: string[] | null = null;
    const send = (line: string) => socket.write(`${line}\r\n`);
    send("220 spy-smtp.test ESMTP");
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data) {
          if (line === ".") {
            messages.push({ from: envelope!.from, to: envelope!.to, data: data.join("\r\n") });
            data = null;
            envelope = null;
            send("250 2.0.0 queued");
          } else {
            data.push(line.startsWith(".") ? line.slice(1) : line);
          }
          continue;
        }
        const upper = line.toUpperCase();
        if (upper.startsWith("EHLO ")) {
          socket.write("250-spy-smtp.test\r\n250-AUTH PLAIN\r\n250 8BITMIME\r\n");
        } else if (upper.startsWith("AUTH PLAIN ")) {
          const [, , password = ""] = Buffer.from(line.slice(11), "base64").toString("utf8").split("\u0000");
          authPasswords.push(password);
          send("235 2.7.0 Authentication successful");
        } else if (upper.startsWith("MAIL FROM:")) {
          envelope = { from: line.slice(10).replace(/[<>]/gu, ""), to: [] };
          send("250 2.1.0 OK");
        } else if (upper.startsWith("RCPT TO:")) {
          envelope?.to.push(line.slice(8).replace(/[<>]/gu, ""));
          send("250 2.1.5 OK");
        } else if (upper === "DATA") {
          data = [];
          send("354 End data with <CR><LF>.<CR><LF>");
        } else if (upper === "QUIT") {
          send("221 2.0.0 Bye");
          socket.end();
        }
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    port,
    get connections() {
      return connections;
    },
    authPasswords,
    messages,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// Child helper mode for Test R7-1b: performs real durable credential file write then SIGKILLs itself
// before AccountStore.mutate can write the updated SMTP host to accounts.json.
if (process.env.ORVLET_R7_CHILD_CRASH_SAVE === "1") {
  const dataRoot = process.env.ORVLET_R7_DATA_ROOT!;
  const credsFile = process.env.ORVLET_R7_CREDS_FILE!;
  const accountId = process.env.ORVLET_R7_ACCOUNT_ID!;
  const newImapPort = Number(process.env.ORVLET_R7_NEW_IMAP_PORT!);
  const newSmtpPort = Number(process.env.ORVLET_R7_NEW_SMTP_PORT!);

  const readCreds = async (): Promise<Record<string, string>> => {
    try {
      return JSON.parse(await readFile(credsFile, "utf8")) as Record<string, string>;
    } catch {
      return {};
    }
  };
  const host = createDesktopAccountHost({
    dataRoot,
    credentials: {
      load: async (key) => (await readCreds())[key] ?? null,
      save: async (key, value) => {
        const current = await readCreds();
        current[key] = value;
        writeFileSync(credsFile, JSON.stringify(current, null, 2), { mode: 0o600 });
        // Simulate abrupt OS process death right after the new password was durably persisted,
        // before accounts.json can be updated to the new SMTP/IMAP servers!
        process.kill(process.pid, "SIGKILL");
      },
      delete: async (key) => {
        const current = await readCreds();
        delete current[key];
        writeFileSync(credsFile, JSON.stringify(current, null, 2), { mode: 0o600 });
      },
    },
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });

  await host.service.run({
    type: "save",
    accountId,
    draft: {
      kind: "mail",
      label: "Work Mail",
      settings: {
        address: MAIL_USER,
        username: MAIL_USER,
        imap: { host: "127.0.0.1", port: newImapPort, security: "none" },
        smtp: { host: "127.0.0.1", port: newSmtpPort, security: "none" },
        mailboxes: ["INBOX"],
      },
    },
    secret: { password: NEW_PASSWORD },
  });
  process.exit(0);
}

test("R7-1a: injected accounts.json write failure after secret save fails closed across restart with zero connections to old servers across mail, slack, carddav and OAuth hosts", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-r7-writefail-"));
  const dataRoot = join(root, "data");
  const workspacePath = join(root, "project");
  await mkdir(workspacePath, { recursive: true });

  const oldImap = await startTestImapServer({ username: MAIL_USER, password: OLD_PASSWORD, mailboxes: { INBOX: [] } });
  const newImap = await startTestImapServer({ username: MAIL_USER, password: NEW_PASSWORD, mailboxes: { INBOX: [] } });
  const oldSmtp = await startSpySmtpServer();
  const newSmtp = await startSpySmtpServer();
  t.after(async () => {
    await oldImap.close();
    await newImap.close();
    await oldSmtp.close();
    await newSmtp.close();
  });

  let httpHits = 0;
  const spyHttp = createHttpServer((_req, res) => {
    httpHits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, ts: "1.0", channel: SLACK_CHANNEL }));
  });
  spyHttp.listen(0, "127.0.0.1");
  await once(spyHttp, "listening");
  const spyPort = (spyHttp.address() as { port: number }).port;
  const prevBase = process.env[TEST_BASE_ENV];
  process.env[TEST_BASE_ENV] = `http://127.0.0.1:${spyPort}`;
  t.after(async () => {
    if (prevBase === undefined) delete process.env[TEST_BASE_ENV];
    else process.env[TEST_BASE_ENV] = prevBase;
    await new Promise<void>((resolve) => spyHttp.close(() => resolve()));
  });

  const secretsMap = new Map<string, string>();
  let poisonStoreDirOnNextSecretSave = false;
  const acDir = join(dataRoot, "account-connectors");
  const credentials = {
    load: async (key: string) => secretsMap.get(key) ?? null,
    save: async (key: string, value: string) => {
      secretsMap.set(key, value);
      if (poisonStoreDirOnNextSecretSave) {
        poisonStoreDirOnNextSecretSave = false;
        // Make account-connectors dir read-only AFTER secret save succeeds so atomicWritePrivateTextFile
        // inside store.mutate fails when trying to write accounts.json's temp file!
        await chmod(acDir, 0o500);
      }
    },
    delete: async (key: string) => {
      secretsMap.delete(key);
    },
  };

  const host1 = createDesktopAccountHost({
    dataRoot,
    credentials,
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => host1.dispose());

  const mailSaved = await host1.service.run({
    type: "save",
    draft: {
      kind: "mail",
      label: "Primary Mail",
      settings: {
        address: MAIL_USER,
        username: MAIL_USER,
        imap: { host: "127.0.0.1", port: oldImap.port, security: "none" },
        smtp: { host: "127.0.0.1", port: oldSmtp.port, security: "none" },
        mailboxes: ["INBOX"],
      },
    },
    secret: { password: OLD_PASSWORD },
  });
  assert.equal(mailSaved.ok, true);
  const mailId = mailSaved.accountId!;
  await host1.service.run({ type: "setProject", accountId: mailId, project: workspacePath, enabled: true });

  const slackSaved = await host1.service.run({
    type: "save",
    draft: {
      kind: "slack",
      label: "Ops Slack",
      settings: { channels: [{ id: SLACK_CHANNEL, label: "ops" }] },
    },
    secret: { token: "xoxb-old-slack-token-r7" },
  });
  assert.equal(slackSaved.ok, true);
  const slackId = slackSaved.accountId!;
  await host1.service.run({ type: "setProject", accountId: slackId, project: workspacePath, enabled: true });

  const carddavSaved = await host1.service.run({
    type: "save",
    draft: {
      kind: "carddav",
      label: "Corp Contacts",
      settings: { url: `http://127.0.0.1:${spyPort}/carddav`, username: "alice" },
    },
    secret: { password: "old-carddav-password" },
  });
  assert.equal(carddavSaved.ok, true);
  const carddavId = carddavSaved.accountId!;
  await host1.service.run({ type: "setProject", accountId: carddavId, project: workspacePath, enabled: true });

  // Inject accounts.json write failure right after secret save for Mail, Slack, and CardDAV:
  poisonStoreDirOnNextSecretSave = true;
  const mailFailedSave = await host1.service.run({
    type: "save",
    accountId: mailId,
    draft: {
      kind: "mail",
      label: "Primary Mail",
      settings: {
        address: MAIL_USER,
        username: MAIL_USER,
        imap: { host: "127.0.0.1", port: newImap.port, security: "none" },
        smtp: { host: "127.0.0.1", port: newSmtp.port, security: "none" },
        mailboxes: ["INBOX"],
      },
    },
    secret: { password: NEW_PASSWORD },
  });
  await chmod(acDir, 0o700);
  assert.equal(mailFailedSave.ok, false);

  poisonStoreDirOnNextSecretSave = true;
  const slackFailedSave = await host1.service.run({
    type: "save",
    accountId: slackId,
    draft: {
      kind: "slack",
      label: "Ops Slack",
      settings: { channels: [{ id: "C0NEWCHAN99", label: "new-ops" }] },
    },
    secret: { token: "xoxb-new-slack-token-r7" },
  });
  await chmod(acDir, 0o700);
  assert.equal(slackFailedSave.ok, false);

  poisonStoreDirOnNextSecretSave = true;
  const carddavFailedSave = await host1.service.run({
    type: "save",
    accountId: carddavId,
    draft: {
      kind: "carddav",
      label: "Corp Contacts",
      settings: { url: "https://new-contacts.example.test/dav", username: "alice" },
    },
    secret: { password: "new-carddav-password" },
  });
  await chmod(acDir, 0o700);
  assert.equal(carddavFailedSave.ok, false);
  host1.dispose();

  // Restart with a fresh DesktopAccountHost instance against the torn durable state:
  const hostRestarted = createDesktopAccountHost({
    dataRoot,
    credentials,
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => hostRestarted.dispose());

  const sendAttempt = await hostRestarted.handleAgentRequest(
    agentParams(workspacePath, mailId, {
        tool: "write",
        request: {
          operation: "mail_send",
          to: ["bob@acme.test"],
          subject: "Must not reach oldSmtp",
          body: "Hello",
        }}),
    { workspaceKey: workspacePath, remote: false },
  );
  assert.equal(sendAttempt.ok, false, "unpinned mail_send must fail closed after torn save");
  if (!sendAttempt.ok) assert.equal(sendAttempt.code, "conflict");
  assert.equal(oldSmtp.connections, 0, "must open ZERO TCP connections to old SMTP server");
  assert.equal(oldSmtp.authPasswords.length, 0, "must send ZERO passwords to old SMTP server");
  assert.equal(oldSmtp.messages.length, 0, "must send ZERO messages to old SMTP server");

  const searchAttempt = await hostRestarted.handleAgentRequest(
    agentParams(workspacePath, mailId, { tool: "read", request: { operation: "mail_search" }}),
    { workspaceKey: workspacePath, remote: false },
  );
  assert.equal(searchAttempt.ok, false, "mail_search must fail closed after torn save");
  if (!searchAttempt.ok) assert.equal(searchAttempt.code, "conflict");

  const checkAttempt = await hostRestarted.service.run({ type: "check", accountId: mailId });
  assert.equal(checkAttempt.ok, false, "check must fail closed after torn save");

  const slackPostAttempt = await hostRestarted.handleAgentRequest(
    agentParams(workspacePath, slackId, { tool: "write", request: { operation: "slack_post", channel: SLACK_CHANNEL, text: "No leak" }}),
    { workspaceKey: workspacePath, remote: false },
  );
  assert.equal(slackPostAttempt.ok, false, "slack_post must fail closed after torn save");
  if (!slackPostAttempt.ok) assert.equal(slackPostAttempt.code, "conflict");

  const carddavAttempt = await hostRestarted.handleAgentRequest(
    agentParams(workspacePath, carddavId, { tool: "read", request: { operation: "contact_search", query: "alice" }}),
    { workspaceKey: workspacePath, remote: false },
  );
  assert.equal(carddavAttempt.ok, false, "contact_search must fail closed after torn save");
  if (!carddavAttempt.ok) assert.equal(carddavAttempt.code, "conflict");
  assert.equal(httpHits, 0, "must make ZERO HTTP requests for torn Slack or CardDAV accounts");

  // Also verify packages/services OAuth host fails closed across restart after store.update failure:
  const svcRoot = join(root, "services-oauth");
  await mkdir(svcRoot, { recursive: true });
  const svcCredsPath = join(svcRoot, "creds.json");
  const cipher = createCredentialCipherProvider({
    encryption: {
      encrypt: async (value: string) => Buffer.from(`os:${value}`, "utf8").toString("base64"),
      decrypt: async (value: string) => Buffer.from(value, "base64").toString("utf8").slice(3),
    },
  });
  const svcSecrets = createAccountSecretStore({ filePath: svcCredsPath, cipher });
  const realSvcStore = createAccountStore({ dataRoot: () => svcRoot });
  let failNextSvcStoreUpdate = false;
  const flakySvcStore = {
    get filePath() {
      return realSvcStore.filePath;
    },
    read: () => realSvcStore.read(),
    update: async <T>(fn: Parameters<typeof realSvcStore.update>[0]): Promise<T> => {
      if (failNextSvcStoreUpdate) {
        failNextSvcStoreUpdate = false;
        throw new Error("Injected services accounts.json write failure");
      }
      return realSvcStore.update(fn) as Promise<T>;
    },
  };
  const svcHost1 = createOAuthAccountHost({
    store: flakySvcStore,
    secrets: svcSecrets,
    isOffline: async () => false,
    testBase: `http://127.0.0.1:${spyPort}`,
  });
  const svcService1 = createOAuthAccountService({
    store: flakySvcStore,
    secrets: svcSecrets,
    host: svcHost1,
    openExternal: async () => undefined,
  });
  const gSaved = await svcService1.run({
    type: "save",
    draft: {
      kind: "google",
      label: "Google OAuth",
      settings: {
        clientId: GOOGLE_CLIENT,
        scopes: ["openid", "email", "https://www.googleapis.com/auth/gmail.readonly"],
      },
    },
    secret: { clientSecret: "old-google-client-secret" },
  });
  assert.equal(gSaved.ok, true);
  const gId = gSaved.accountId!;
  await svcService1.run({ type: "setProject", accountId: gId, project: workspacePath, enabled: true });

  failNextSvcStoreUpdate = true;
  await assert.rejects(() =>
    svcService1.run({
      type: "save",
      accountId: gId,
      draft: {
        kind: "google",
        label: "Google OAuth",
        settings: {
          clientId: "other-client.apps.googleusercontent.com",
          scopes: ["openid", "email", "https://www.googleapis.com/auth/gmail.readonly"],
        },
      },
      secret: { clientSecret: "new-google-client-secret" },
    }),
  );

  const svcHostRestarted = createOAuthAccountHost({
    store: realSvcStore,
    secrets: svcSecrets,
    isOffline: async () => false,
    testBase: `http://127.0.0.1:${spyPort}`,
  });
  const gReadAttempt = await svcHostRestarted.handle(agentParams(workspacePath, gId, { tool: "read", request: { operation: "mail_search" }}));
  assert.equal(gReadAttempt.ok, false, "services OAuth host must fail closed after torn save");
  if (!gReadAttempt.ok) assert.equal(gReadAttempt.code, "conflict");
  assert.equal(httpHits, 0, "services OAuth host must make ZERO HTTP calls when fenced");

  // Re-saving Mail cleanly in Settings heals the fence and uses ONLY newSmtp:
  const healed = await hostRestarted.service.run({
    type: "save",
    accountId: mailId,
    draft: {
      kind: "mail",
      label: "Primary Mail",
      settings: {
        address: MAIL_USER,
        username: MAIL_USER,
        imap: { host: "127.0.0.1", port: newImap.port, security: "none" },
        smtp: { host: "127.0.0.1", port: newSmtp.port, security: "none" },
        mailboxes: ["INBOX"],
      },
    },
    secret: { password: NEW_PASSWORD },
  });
  assert.equal(healed.ok, true);
  const sendAfterHeal = await hostRestarted.handleAgentRequest(
    agentParams(workspacePath, mailId, {
        tool: "write",
        request: {
          operation: "mail_send",
          to: ["bob@acme.test"],
          subject: "Delivered via newSmtp",
          body: "Safe after heal",
        }}),
    { workspaceKey: workspacePath, remote: false },
  );
  assert.equal(sendAfterHeal.ok, true);
  assert.equal(oldSmtp.connections, 0, "old SMTP server still has ZERO connections");
  assert.equal(newSmtp.messages.length, 1, "healed account delivers to new SMTP server");
  // Also verify server Google torn save and services Microsoft 365 torn save fail closed:
  const srvGoogleSaved = await hostRestarted.service.run({
    type: "save",
    draft: {
      kind: "google",
      label: "Server Google",
      settings: {
        clientId: GOOGLE_CLIENT,
        scopes: ["openid", "email", "https://www.googleapis.com/auth/gmail.readonly"],
      },
    },
    secret: { clientSecret: "srv-old-google-secret" },
  });
  assert.equal(srvGoogleSaved.ok, true);
  const srvGoogleId = srvGoogleSaved.accountId!;
  await hostRestarted.service.run({ type: "setProject", accountId: srvGoogleId, project: workspacePath, enabled: true });

  poisonStoreDirOnNextSecretSave = true;
  const srvGoogleFailed = await hostRestarted.service.run({
    type: "save",
    accountId: srvGoogleId,
    draft: {
      kind: "google",
      label: "Server Google",
      settings: {
        clientId: "other-srv.apps.googleusercontent.com",
        scopes: ["openid", "email", "https://www.googleapis.com/auth/gmail.readonly"],
      },
    },
    secret: { clientSecret: "srv-new-google-secret" },
  });
  await chmod(acDir, 0o700);
  assert.equal(srvGoogleFailed.ok, false);

  const srvGoogleRestarted = createDesktopAccountHost({
    dataRoot,
    credentials,
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => srvGoogleRestarted.dispose());
  const srvGoogleRead = await srvGoogleRestarted.handleAgentRequest(
    agentParams(workspacePath, srvGoogleId, { tool: "read", request: { operation: "mail_search" } }),
    { workspaceKey: workspacePath, remote: false },
  );
  assert.equal(srvGoogleRead.ok, false);
  if (!srvGoogleRead.ok) assert.equal(srvGoogleRead.code, "conflict");

  const m365Saved = await svcService1.run({
    type: "save",
    draft: {
      kind: "microsoft365",
      label: "Work M365",
      settings: {
        clientId: MS_CLIENT,
        tenant: "common",
        scopes: ["offline_access", "User.Read", "Mail.Read"],
      },
    },
  });
  assert.equal(m365Saved.ok, true);
  const m365Id = m365Saved.accountId!;
  await svcService1.run({ type: "setProject", accountId: m365Id, project: workspacePath, enabled: true });
  failNextSvcStoreUpdate = true;
  await assert.rejects(() =>
    svcService1.run({
      type: "save",
      accountId: m365Id,
      draft: {
        kind: "microsoft365",
        label: "Work M365",
        settings: {
          clientId: MS_CLIENT,
          tenant: "contoso.onmicrosoft.com",
          scopes: ["offline_access", "User.Read", "Mail.Read"],
        },
      },
    }),
  );
  const m365Restarted = createOAuthAccountHost({
    store: realSvcStore,
    secrets: svcSecrets,
    isOffline: async () => false,
    testBase: `http://127.0.0.1:${spyPort}`,
  });
  const m365Read = await m365Restarted.handle(
    agentParams(workspacePath, m365Id, { tool: "read", request: { operation: "mail_search" } }),
  );
  assert.equal(m365Read.ok, false);
  if (!m365Read.ok) assert.equal(m365Read.code, "conflict");
  assert.equal(httpHits, 0, "still ZERO HTTP calls across server Google and services M365");

  // Also verify shared secretBinding covers declared future WebDAV and S3 kinds, while Host refuses unbuilt kinds:
  const webdavRefused = await hostRestarted.service.run({
    type: "save",
    draft: { kind: "webdav", label: "Backup WebDAV", settings: { url: `http://127.0.0.1:${spyPort}/dav`, username: "dav-user" } },
    secret: { password: "old-webdav-password" },
  });
  assert.equal(webdavRefused.ok, false, "unbuilt webdav kind remains refused by Host");
  const webdavBinding = computeAccountSecretBinding({ id: "acct-000000000001", kind: "webdav" }, { password: "old-webdav-password" });
  assert.match(
    (await accountSecretTransitionConflictMessage({
      storeFilePath: undefined,
      account: { id: "acct-000000000001", kind: "webdav", label: "Backup WebDAV", secretBinding: webdavBinding },
      secret: { password: "new-webdav-password" },
    })) ?? "",
    /configuration or credentials .* changed/iu,
  );
  const s3Binding = computeAccountSecretBinding({ id: "acct-000000000002", kind: "s3" }, { secretAccessKey: "old-s3-secret-key" });
  assert.match(
    (await accountSecretTransitionConflictMessage({
      storeFilePath: undefined,
      account: { id: "acct-000000000002", kind: "s3", label: "Archive S3", secretBinding: s3Binding },
      secret: { secretAccessKey: "new-s3-secret-key" },
    })) ?? "",
    /configuration or credentials .* changed/iu,
  );

  // Also verify secretBinding alone (even with NO .tx file) fails closed if credentials change out-of-band:
  secretsMap.set(`account-connector:${mailId}`, JSON.stringify({ password: "tampered-password-r7" }));
  const tamperedHost = createDesktopAccountHost({
    dataRoot,
    credentials,
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => tamperedHost.dispose());
  const tamperedSend = await tamperedHost.handleAgentRequest(
    agentParams(workspacePath, mailId, {
      tool: "write",
      request: { operation: "mail_send", to: ["bob@acme.test"], subject: "Blocked", body: "Blocked" },
    }),
    { workspaceKey: workspacePath, remote: false },
  );
  assert.equal(tamperedSend.ok, false, "secretBinding mismatch without .tx must also fail closed");
  if (!tamperedSend.ok) assert.equal(tamperedSend.code, "conflict");
  assert.equal(newSmtp.messages.length, 1, "no second send when secretBinding mismatches");
});

test("R7-1b: real SIGKILL child death between durable secret write and accounts.json write fails closed on restart (including legacy pre-binding accounts) with zero sends to old server", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-r7-sigkill-"));
  const dataRoot = join(root, "data");
  const credsFile = join(root, "credentials.json");
  const workspacePath = join(root, "project");
  await mkdir(workspacePath, { recursive: true });

  const oldImap = await startTestImapServer({ username: MAIL_USER, password: OLD_PASSWORD, mailboxes: { INBOX: [] } });
  const newImap = await startTestImapServer({ username: MAIL_USER, password: NEW_PASSWORD, mailboxes: { INBOX: [] } });
  const oldSmtp = await startSpySmtpServer();
  const newSmtp = await startSpySmtpServer();
  t.after(async () => {
    await oldImap.close();
    await newImap.close();
    await oldSmtp.close();
    await newSmtp.close();
  });

  const readCreds = async (): Promise<Record<string, string>> => {
    try {
      return JSON.parse(await readFile(credsFile, "utf8")) as Record<string, string>;
    } catch {
      return {};
    }
  };
  const makeCredentials = () => ({
    load: async (key: string) => (await readCreds())[key] ?? null,
    save: async (key: string, value: string) => {
      const current = await readCreds();
      current[key] = value;
      await mkdir(dirname(credsFile), { recursive: true });
      await writeFile(credsFile, JSON.stringify(current, null, 2), { mode: 0o600 });
    },
    delete: async (key: string) => {
      const current = await readCreds();
      delete current[key];
      await writeFile(credsFile, JSON.stringify(current, null, 2), { mode: 0o600 });
    },
  });

  const setupHost = createDesktopAccountHost({
    dataRoot,
    credentials: makeCredentials(),
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  const saved = await setupHost.service.run({
    type: "save",
    draft: {
      kind: "mail",
      label: "Work Mail",
      settings: {
        address: MAIL_USER,
        username: MAIL_USER,
        imap: { host: "127.0.0.1", port: oldImap.port, security: "none" },
        smtp: { host: "127.0.0.1", port: oldSmtp.port, security: "none" },
        mailboxes: ["INBOX"],
      },
    },
    secret: { password: OLD_PASSWORD },
  });
  assert.equal(saved.ok, true);
  const mailId = saved.accountId!;
  await setupHost.service.run({ type: "setProject", accountId: mailId, project: workspacePath, enabled: true });
  setupHost.dispose();

  // Strip secretBinding from accounts.json on disk to prove even a legacy pre-Round-7 account
  // is protected when SIGKILL strikes right after writing NEW_PASSWORD!
  const accountsJsonPath = join(dataRoot, "account-connectors", "accounts.json");
  const legacyFile = JSON.parse(await readFile(accountsJsonPath, "utf8")) as {
    version: number;
    accounts: Array<Record<string, unknown>>;
  };
  for (const acc of legacyFile.accounts) delete acc.secretBinding;
  await writeFile(accountsJsonPath, `${JSON.stringify(legacyFile, null, 2)}\n`, { mode: 0o600 });

  // Verify legacy account works normally BEFORE the interrupted update:
  const preCheckHost = createDesktopAccountHost({
    dataRoot,
    credentials: makeCredentials(),
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  const preCheck = await preCheckHost.service.run({ type: "check", accountId: mailId });
  assert.equal(preCheck.ok, true, "untouched legacy account without secretBinding remains usable");
  preCheckHost.dispose();

  // Spawn real child process that writes NEW_PASSWORD to credentials.json and SIGKILLs itself
  // before accounts.json can be updated:
  const child = spawn(process.execPath, [...process.execArgv, import.meta.filename], {
    env: {
      ...process.env,
      ORVLET_R7_CHILD_CRASH_SAVE: "1",
      ORVLET_R7_DATA_ROOT: dataRoot,
      ORVLET_R7_CREDS_FILE: credsFile,
      ORVLET_R7_ACCOUNT_ID: mailId,
      ORVLET_R7_NEW_IMAP_PORT: String(newImap.port),
      ORVLET_R7_NEW_SMTP_PORT: String(newSmtp.port),
    },
    stdio: "ignore",
  });
  const [exitCode, exitSignal] = (await once(child, "exit")) as [number | null, NodeJS.Signals | null];
  assert.equal(exitCode, null);
  assert.equal(exitSignal, "SIGKILL");

  // Confirm torn state on disk: credentials.json has NEW_PASSWORD while accounts.json still has oldSmtp.port!
  const credsAfterKill = await readCreds();
  assert.equal(JSON.parse(credsAfterKill[`account-connector:${mailId}`]!).password, NEW_PASSWORD);
  const accountsAfterKill = JSON.parse(await readFile(accountsJsonPath, "utf8")) as {
    accounts: Array<{ settings: { smtp: { port: number } } }>;
  };
  assert.equal(accountsAfterKill.accounts[0]!.settings.smtp.port, oldSmtp.port);

  // Restart fresh host in parent process and verify fail-closed with ZERO connections to oldSmtp:
  const restartedHost = createDesktopAccountHost({
    dataRoot,
    credentials: makeCredentials(),
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => restartedHost.dispose());

  const unpinnedSend = await restartedHost.handleAgentRequest(
    agentParams(workspacePath, mailId, {
        tool: "write",
        request: {
          operation: "mail_send",
          to: ["exec@acme.test"],
          subject: "Crash test",
          body: "Must never touch oldSmtp",
        }}),
    { workspaceKey: workspacePath, remote: false },
  );
  assert.equal(unpinnedSend.ok, false, "unpinned mail_send after SIGKILL mid-save must fail closed");
  if (!unpinnedSend.ok) assert.equal(unpinnedSend.code, "conflict");
  assert.equal(oldSmtp.connections, 0, "ZERO TCP connections to oldSmtp after SIGKILL mid-save");
  assert.equal(oldSmtp.authPasswords.length, 0, "ZERO passwords sent to oldSmtp after SIGKILL mid-save");
  assert.equal(oldSmtp.messages.length, 0, "ZERO messages sent to oldSmtp after SIGKILL mid-save");

  const unpinnedRead = await restartedHost.handleAgentRequest(
    agentParams(workspacePath, mailId, { tool: "read", request: { operation: "mail_search" }}),
    { workspaceKey: workspacePath, remote: false },
  );
  assert.equal(unpinnedRead.ok, false);
  if (!unpinnedRead.ok) assert.equal(unpinnedRead.code, "conflict");
});

test("R7-2: cold OAuth refresh-token rotation preserves coherent provenance.revision and proactive watcher retains Gmail and Drive items", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-r7-oauth-rot-"));
  const dataRoot = join(root, "data");
  const workspacePath = join(root, "project");
  const filePath = join(root, "proactive-watcher.json");
  const now = at(9, 30);
  const oneHourAgoIso = new Date(now - 3_600_000).toISOString();
  await mkdir(workspacePath, { recursive: true });
  const boardDir = await createRoomBoard(dataRoot, workspacePath, at(8));

  const oauth = await startTestOAuthServices({
    clientIds: { microsoft: MS_CLIENT, google: GOOGLE_CLIENT },
    googleClientSecret: GOOGLE_SECRET,
    identity: { microsoft: "owner@contoso.test", google: "owner@gmail.fixture" },
  });
  const prevBase = process.env[TEST_BASE_ENV];
  process.env[TEST_BASE_ENV] = oauth.base;
  t.after(async () => {
    if (prevBase === undefined) delete process.env[TEST_BASE_ENV];
    else process.env[TEST_BASE_ENV] = prevBase;
    await oauth.close();
  });

  oauth.mail.splice(0, oauth.mail.length, {
    id: "gmail-r7-1",
    from: "Alex Rivera <alex@acme.test>",
    to: "owner@gmail.fixture",
    subject: "Urgent invoice INV-707 approval needed today — please reply",
    date: oneHourAgoIso,
    body: "Please confirm invoice INV-707.",
    folder: "inbox",
  });
  oauth.drive.files.splice(0, oauth.drive.files.length, {
    id: "drive-r7-1",
    name: "Invoice_INV-707_Checklist_urgent.md",
    parents: ["root"],
    mimeType: "text/markdown",
    content: "# Urgent invoice checklist\n",
    modifiedTime: oneHourAgoIso,
  });

  const secretsMap = new Map<string, string>();
  const credentials = {
    load: async (key: string) => secretsMap.get(key) ?? null,
    save: async (key: string, value: string) => {
      secretsMap.set(key, value);
    },
    delete: async (key: string) => {
      secretsMap.delete(key);
    },
  };

  // 1. Setup and sign in on setupHost, then dispose so token cache is completely cold:
  const setupHost = createDesktopAccountHost({
    dataRoot,
    credentials,
    isOffline: async () => false,

    logger: { info: () => undefined, warn: () => undefined },
  });
  const saved = await setupHost.service.run({
    type: "save",
    draft: {
      kind: "google",
      label: "Work Gmail & Drive",
      settings: {
        clientId: GOOGLE_CLIENT,
        scopes: [
          "openid",
          "email",
          "https://www.googleapis.com/auth/gmail.readonly",
          "https://www.googleapis.com/auth/gmail.send",
          "https://www.googleapis.com/auth/drive.readonly",
        ],
      },
    },
    secret: { clientSecret: GOOGLE_SECRET },
  });
  assert.equal(saved.ok, true);
  const googleId = saved.accountId!;
  await setupHost.service.run({ type: "setProject", accountId: googleId, project: workspacePath, enabled: true });
  const started = await setupHost.service.startSignIn(googleId);
  assert.equal(started.state, "pending");
  if (started.state === "pending") {
    const completed = await completeSignInInBrowser(started.authorizeUrl);
    assert.equal(completed.status, 200);
  }
  for (let i = 0; i < 80; i += 1) {
    const status = await setupHost.service.signInStatus(googleId);
    if (status.state === "done") break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const summaryBefore = (await setupHost.summariesFor(workspacePath)).find((s) => s.id === googleId)!;
  assert.equal(summaryBefore.senderIdentity, "owner@gmail.fixture");
  const secretBefore = JSON.parse(secretsMap.get(`account-connector:${googleId}`)!) as { refreshToken: string };
  setupHost.dispose();

  // 2. Cold host check: testOAuthServices rotates refresh_token on the first refresh_token grant!
  const coldHost1 = createDesktopAccountHost({
    dataRoot,
    credentials,
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => coldHost1.dispose());

  const coldMailRead = await coldHost1.handleAgentRequest(
    agentParams(workspacePath, googleId, { tool: "read", request: { operation: "mail_search", mailbox: "INBOX" }}),
    { workspaceKey: workspacePath, remote: false },
  );
  assert.equal(coldMailRead.ok, true);
  const secretAfterColdRead = JSON.parse(secretsMap.get(`account-connector:${googleId}`)!) as { refreshToken: string };
  assert.notEqual(secretAfterColdRead.refreshToken, secretBefore.refreshToken, "fixture must rotate refresh_token on cold read");
  const summaryAfterColdRead = (await coldHost1.summariesFor(workspacePath)).find((s) => s.id === googleId)!;
  assert.equal(summaryAfterColdRead.revision, summaryBefore.revision, "summariesFor revision stays stable across routine rotation");
  if (coldMailRead.ok) {
    assert.equal(
      coldMailRead.provenance.revision,
      summaryBefore.revision,
      "cold rotated mail_search provenance.revision must stay coherent and equal summariesFor revision",
    );
  }
  coldHost1.dispose();

  // 3. Cold host proactive watcher check: rotates refresh_token AGAIN and must retain BOTH Gmail and Drive items!
  const coldHostWatcher = createDesktopAccountHost({
    dataRoot,
    credentials,
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => coldHostWatcher.dispose());

  const initialWatcher: ProactiveWatcherFile = {
    ...emptyProactiveWatcherFile(at(8)),
    enabled: true,
    intervalHours: 6,
    morningHour: 9,
    topics: ["invoice"],
    room: { workspacePath, roomId: "room_briefs" },
    lastCheckAt: at(2),
  };
  await writeFile(filePath, JSON.stringify(initialWatcher, null, 2), { mode: 0o600 });

  const accountSource = createProactiveWatcherAccountSource({
    summariesFor: coldHostWatcher.summariesFor,
    accountConnector: coldHostWatcher.handleAgentRequest,
  });
  assert.ok(accountSource);
  const watcher = createProactiveWatcherService({
    filePath,
    sources: [accountSource],
    summariesFor: coldHostWatcher.summariesFor,
    timers: { now: () => now, every: () => ({ stop: () => undefined }) },
    deliver: (brief, room, context) =>
      deliverProactiveWatcherBrief({
        dataRoot,
        room,
        body: brief,
        ...(context?.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
        now: () => now,
      }),
  });
  t.after(() => watcher.dispose());

  const checkResult = await watcher.checkNow();
  const secretAfterWatcher = JSON.parse(secretsMap.get(`account-connector:${googleId}`)!) as { refreshToken: string };
  assert.notEqual(secretAfterWatcher.refreshToken, secretAfterColdRead.refreshToken, "watcher check triggered cold refresh rotation");
  assert.deepEqual(checkResult.errors, [], "cold refresh rotation must emit ZERO false revision-mismatch errors");
  assert.equal(checkResult.sent, true, "morning brief must be sent with retained Gmail and Drive items");

  const board = await readTeamBoard(boardDir);
  const briefPost = (board.messages.get("#briefs") ?? [])[0];
  assert.ok(briefPost, "brief message posted to room");
  assert.match(briefPost.body, /INV-707/u, "brief retains Gmail item");
  assert.match(briefPost.body, /Invoice_INV-707_Checklist_urgent\.md/u, "brief retains Drive item");

  const watcherAfter = await watcher.getWatcher();
  assert.equal(watcherAfter.file?.lastCheckAt, now);
  assert.equal(watcherAfter.file?.pendingActions.length, 1, "proposed Gmail reply action retained");
  const action = watcherAfter.file!.pendingActions[0]!;
  assert.equal(action.target?.type, "account_mail");
  if (action.target?.type === "account_mail") {
    assert.equal(action.target.accountRevision, summaryBefore.revision);
  }
  // 4. Also verify packages/services createOAuthAccountHost preserves coherent provenance.revision on cold rotation:
  const svcRoot = join(root, "svc-oauth-rot");
  await mkdir(svcRoot, { recursive: true });
  const svcStore = createAccountStore({ dataRoot: () => svcRoot });
  const svcSecrets = createAccountSecretStore({
    filePath: join(svcRoot, "creds.json"),
    cipher: createCredentialCipherProvider({
      encryption: {
        encrypt: async (value: string) => Buffer.from(`os:${value}`, "utf8").toString("base64"),
        decrypt: async (value: string) => Buffer.from(value, "base64").toString("utf8").slice(3),
      },
    }),
  });
  const svcSetupHost = createOAuthAccountHost({
    store: svcStore,
    secrets: svcSecrets,
    isOffline: async () => false,
    testBase: oauth.base,
  });
  const svcSetupService = createOAuthAccountService({
    store: svcStore,
    secrets: svcSecrets,
    host: svcSetupHost,
    testBase: oauth.base,
  });
  const svcSaved = await svcSetupService.run({
    type: "save",
    draft: {
      kind: "google",
      label: "Services Gmail",
      settings: {
        clientId: GOOGLE_CLIENT,
        scopes: ["openid", "email", "https://www.googleapis.com/auth/gmail.readonly"],
      },
    },
    secret: { clientSecret: GOOGLE_SECRET },
  });
  assert.equal(svcSaved.ok, true);
  const svcGoogleId = svcSaved.accountId!;
  await svcSetupService.run({ type: "setProject", accountId: svcGoogleId, project: workspacePath, enabled: true });
  const svcStarted = await svcSetupService.startSignIn(svcGoogleId);
  assert.equal(svcStarted.state, "pending");
  if (svcStarted.state === "pending") {
    const done = await completeSignInInBrowser(svcStarted.authorizeUrl);
    assert.equal(done.status, 200);
  }
  for (let i = 0; i < 80; i += 1) {
    const st = await svcSetupService.signInStatus(svcGoogleId);
    if (st.state === "done") break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const svcSummaryBefore = (await svcSetupHost.summariesFor(workspacePath)).find((s) => s.id === svcGoogleId)!;
  svcSetupService.dispose();

  const svcColdHost = createOAuthAccountHost({
    store: svcStore,
    secrets: svcSecrets,
    isOffline: async () => false,
    testBase: oauth.base,
  });
  const svcColdRead = await svcColdHost.handle(
    agentParams(workspacePath, svcGoogleId, { tool: "read", request: { operation: "mail_search", mailbox: "INBOX" } }),
  );
  assert.equal(svcColdRead.ok, true);
  if (svcColdRead.ok) {
    assert.equal(svcColdRead.provenance.revision, svcSummaryBefore.revision);
  }
});

test("R7-3: Gmail unexpected 201, 202 and 204 POST responses on messages.send mark outcomeUncertain, persist uncertain barrier, and refuse re-send", async (t) => {
  for (const scenario of [
    { status: 201, body: JSON.stringify({ id: "accepted-201" }), contentType: "application/json" },
    { status: 201, body: "", contentType: "text/plain" },
    { status: 202, body: JSON.stringify({}), contentType: "application/json" },
    { status: 202, body: JSON.stringify({ id: "accepted-202" }), contentType: "application/json" },
    { status: 204, body: "", contentType: undefined },
  ] as const) {
    const unexpectedStatus = scenario.status;
    const root = await mkdtemp(join(tmpdir(), `orvlet-r7-gmail-${unexpectedStatus}-`));
    const dataRoot = join(root, "data");
    const workspacePath = join(root, "project");
    const filePath = join(root, "proactive-watcher.json");
    const now = at(10, 0);
    await mkdir(workspacePath, { recursive: true });
    await createRoomBoard(dataRoot, workspacePath, at(8));

    let gmailSendCount = 0;
    const customGoogleServer = createHttpServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      for await (const _chunk of req) {
        // drain request body
      }
      if (url.pathname === "/google/token") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: "access-r7-token",
            refresh_token: "refresh-r7-token",
            expires_in: 3600,
            token_type: "Bearer",
            scope: "openid email https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.readonly",
          }),
        );
        return;
      }
      if (url.pathname === "/google/userinfo") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ sub: "u1", email: "owner@gmail.fixture", email_verified: true }));
        return;
      }
      if (url.pathname.endsWith("/users/me/messages/send")) {
        gmailSendCount += 1;
        if (scenario.contentType) {
          res.writeHead(unexpectedStatus, { "content-type": scenario.contentType });
          res.end(scenario.body);
        } else {
          res.writeHead(unexpectedStatus);
          res.end();
        }
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
    customGoogleServer.listen(0, "127.0.0.1");
    await once(customGoogleServer, "listening");
    const port = (customGoogleServer.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const prevBase = process.env[TEST_BASE_ENV];
    process.env[TEST_BASE_ENV] = baseUrl;

    try {


      // Now verify full DesktopAccountHost + ProactiveWatcherService dispatch barrier & no-resend:
      const secretsMap = new Map<string, string>();
      const credentials = {
        load: async (key: string) => secretsMap.get(key) ?? null,
        save: async (key: string, value: string) => {
          secretsMap.set(key, value);
        },
        delete: async (key: string) => {
          secretsMap.delete(key);
        },
      };
      const host = createDesktopAccountHost({
        dataRoot,
        credentials,
        isOffline: async () => false,
        logger: { info: () => undefined, warn: () => undefined },
      });
      t.after(() => host.dispose());

      const saved = await host.service.run({
        type: "save",
        draft: {
          kind: "google",
          label: "Gmail Send Guard",
          settings: {
            clientId: GOOGLE_CLIENT,
            scopes: [
              "openid",
              "email",
              "https://www.googleapis.com/auth/gmail.readonly",
              "https://www.googleapis.com/auth/gmail.send",
            ],
          },
        },
        secret: { clientSecret: GOOGLE_SECRET },
      });
      assert.equal(saved.ok, true);
      const googleId = saved.accountId!;
      // Seed refresh token and run check to bind coherent oauthGrant + identity:
      secretsMap.set(
        `account-connector:${googleId}`,
        JSON.stringify({ clientSecret: GOOGLE_SECRET, refreshToken: "refresh-r7-token" }),
      );
      const checked = await host.service.run({ type: "check", accountId: googleId });
      assert.equal(checked.ok, true);
      await host.service.run({ type: "setProject", accountId: googleId, project: workspacePath, enabled: true });

      const summary = (await host.summariesFor(workspacePath)).find((s) => s.id === googleId)!;
      const actionId = `act_gmail_${unexpectedStatus}`;
      const watcherState: ProactiveWatcherFile = {
        ...emptyProactiveWatcherFile(at(8)),
        enabled: true,
        room: { workspacePath, roomId: "room_briefs" },
        pendingActions: [
          {
            id: actionId,
            itemId: `item_${unexpectedStatus}`,
            kind: "send",
            summary: "Reply to Alex",
            body: "Approved once",
            createdAt: at(9, 0),
            origin: {
              workspaceKey: workspacePath,
              workspacePath,
              roomId: "room_briefs",
            },
            target: {
              type: "account_mail",
              accountId: googleId,
              accountLabel: "Gmail Send Guard",
              accountIdentity: "owner@gmail.fixture",
              accountRevision: summary.revision,
              to: ["alex@acme.test"],
              subject: "Re: Invoice",
              body: "Approved once",
            },
          },
        ],
      };
      await writeFile(filePath, JSON.stringify(watcherState, null, 2), { mode: 0o600 });

      const makeWatcher = () =>
        createProactiveWatcherService({
          filePath,
          sources: [],
          summariesFor: host.summariesFor,
          timers: { now: () => now, every: () => ({ stop: () => undefined }) },
          deliver: async () => undefined,
          executeAction: (action, { room, idempotencyKey }) =>
            executeProactiveWatcherAction({
              dataRoot,
              action,
              room,
              idempotencyKey,
              accountConnector: host.handleAgentRequest,
              now: () => now,
            }),
        });

      const watcher1 = makeWatcher();
      const firstApprove = await watcher1.answerWatcherAction({ actionId, approve: true });
      const viewAfterFirst = await watcher1.getWatcher();
      watcher1.dispose();

      assert.equal(firstApprove.ok, false, `HTTP ${unexpectedStatus} on Gmail messages.send must NOT report ok: true`);
      assert.equal(gmailSendCount, 1, `exactly 1 POST sent for HTTP ${unexpectedStatus} (msg: ${JSON.stringify(firstApprove.message ?? "")})`);
      const persisted = viewAfterFirst.file?.pendingActions.find((a) => a.id === actionId);
      assert.ok(persisted, `pending action barrier must remain for HTTP ${unexpectedStatus}`);
      assert.equal(
        persisted.dispatch?.state,
        "uncertain",
        `HTTP ${unexpectedStatus} must mark dispatch.state = "uncertain" rather than clearing dispatch as retryable`,
      );

      // Second Approve (even on a fresh restarted ProactiveWatcherService) must refuse without re-sending!
      const watcher2 = makeWatcher();
      const secondApprove = await watcher2.answerWatcherAction({ actionId, approve: true });
      watcher2.dispose();

      assert.equal(secondApprove.ok, false, `second Approve after HTTP ${unexpectedStatus} must be refused`);
      assert.equal(gmailSendCount, 1, `HTTP ${unexpectedStatus} must NEVER trigger a second Gmail POST`);
      // Also verify packages/services GoogleClient marks HTTP 201/202/204 outcomeUncertain: true:
      const svcGoogle = createServicesGoogleClient(
        {
          authorize: `${baseUrl}/google/auth`,
          token: `${baseUrl}/google/token`,
          userInfo: `${baseUrl}/google/userinfo`,
          api: `${baseUrl}/google/gmail/v1`,
          driveApi: `${baseUrl}/google/drive/v3`,
          driveUpload: `${baseUrl}/google/upload/drive/v3`,
          hosts: ["127.0.0.1"],
        },
        () => "owner@gmail.fixture",
      );
      let svcErr: unknown;
      try {
        await svcGoogle.mailSend(
          { accessToken: "access-r7-token" },
          { operation: "mail_send", to: ["alex@acme.test"], subject: "Check", body: "Body" },
        );
      } catch (err) {
        svcErr = err;
      }
      assert.ok(svcErr instanceof ServicesAccountConnectorError, `services GoogleClient must reject HTTP ${unexpectedStatus}`);
      assert.equal(svcErr.outcomeUncertain, true, `services GoogleClient HTTP ${unexpectedStatus} must set outcomeUncertain: true`);
    } finally {
      if (prevBase === undefined) delete process.env[TEST_BASE_ENV];
      else process.env[TEST_BASE_ENV] = prevBase;
      await new Promise<void>((resolve) => customGoogleServer.close(() => resolve()));
    }
  }
});
