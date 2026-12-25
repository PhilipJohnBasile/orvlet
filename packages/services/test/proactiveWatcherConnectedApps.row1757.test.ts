// Connected apps and approved exact actions for the proactive watcher
// (specs/proactive-watcher.md, specs/account-connectors.md; row 1757).
// Run with: pnpm exec tsx --test packages/services/test/proactiveWatcherConnectedApps.row1757.test.ts
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { createServer, type Socket } from "node:net";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  commitTeamBoardEvents,
  readTeamBoard,
  teamBoardDir,
  teamBoardWorkspaceKey,
} from "@orvlet/shared/team-board-node";
import {
  emptyProactiveWatcherFile,
  type ProactiveWatcherFile,
} from "@orvlet/shared/proactive-watcher";
import { readOAuthSignInClaim } from "@orvlet/shared/node";
import { AccountConnectorsService as ServerAccountConnectorsService } from "../../server/src/account-connectors/accountConnectorsService.ts";
import { createAccountConnectorsHost as createDesktopAccountHost } from "../../desktop/src/host/accountConnectorsHost.ts";
import { createAccountConnectorsHost as createOAuthAccountHost } from "../src/account-connectors/accountConnectorsHost.ts";
import { createAccountConnectorsService as createOAuthAccountService } from "../src/account-connectors/accountConnectorsService.ts";
import { createAccountSecretStore } from "../src/account-connectors/accountSecrets.ts";
import { createAccountStore } from "../src/account-connectors/accountStore.ts";
import { createCredentialCipherProvider } from "../src/credential/providers/credentialCipherProvider.ts";
import { createProactiveWatcherAccountSource } from "../src/proactive-watcher/proactiveWatcherAccountSource.ts";
import { executeProactiveWatcherAction } from "../src/proactive-watcher/proactiveWatcherActionExecutor.ts";
import { deliverProactiveWatcherBrief } from "../src/proactive-watcher/proactiveWatcherDelivery.js";
import { createProactiveWatcherService } from "../src/proactive-watcher/proactiveWatcherService.js";
import { startTestImapServer } from "../../../tests/support/testImapServer.ts";
import { completeSignInInBrowser, startTestOAuthServices } from "../../../tests/support/testOAuthServices.ts";
import { startTestSmtpServer } from "../../../tests/support/testSmtpServer.ts";

const TEST_BASE_ENV = "ORVLET_ACCOUNT_CONNECTORS_TEST_API_BASE_URL";
const MAIL_USER = "me@fixture.test";
const MAIL_PASSWORD = "imap-password-1757-fixture";
const SLACK_TOKEN = "xoxb-fixture-1757-token-value";
const SLACK_CHANNEL = "C0RELEASE01";
const GOOGLE_CLIENT = "1757-fixture.apps.googleusercontent.com";
const GOOGLE_SECRET = "GOCSPX-fixture-secret-value-1757";
const MS_CLIENT = "11111111-2222-3333-4444-555555555555";

const at = (hour: number, minute = 0, day = 29) => new Date(2026, 9, day, hour, minute).getTime();

function rfc822(from: string, subject: string, isoDate: string, body: string): string {
  return [
    `From: ${from}`,
    `To: ${MAIL_USER}`,
    `Subject: ${subject}`,
    `Date: ${new Date(isoDate).toUTCString()}`,
    "Content-Type: text/plain; charset=utf-8",
    "",
    body,
    "",
  ].join("\r\n");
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

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
function imapInternalDate(isoDate: string): string {
  const d = new Date(isoDate);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getUTCDate())}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} +0000`;
}

test("checks connected Slack, Gmail, Drive and IMAP accounts on interval, posts one morning brief, and executes sends only after explicit approval", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-watcher-connected-1757-"));
  const dataRoot = join(root, "data");
  const workspacePath = join(root, "project");
  const otherWorkspacePath = join(root, "other-project");
  const filePath = join(root, "proactive-watcher.json");
  const now = at(9, 30);
  const oneHourAgoIso = new Date(now - 3_600_000).toISOString();
  const slackTs = ((now - 2_400_000) / 1_000).toFixed(6);

  const imap = await startTestImapServer({
    username: MAIL_USER,
    password: MAIL_PASSWORD,
    mailboxes: {
      INBOX: [
        {
          uid: 101,
          from: { name: "Ada Lovelace", address: "ada@acme.test" },
          to: MAIL_USER,
          subject: "Invoice INV-42 due today",
          internalDate: imapInternalDate(oneHourAgoIso),
          raw: rfc822("Ada Lovelace <ada@acme.test>", "Invoice INV-42 due today", oneHourAgoIso, "Secret body line that must never reach proactive-watcher.json"),
        },
        {
          uid: 102,
          from: { name: "Promo Digest", address: "no-reply@promo.test" },
          to: MAIL_USER,
          subject: "Weekly invoice newsletter — unsubscribe anytime",
          internalDate: imapInternalDate(oneHourAgoIso),
          raw: rfc822("Promo Digest <no-reply@promo.test>", "Weekly invoice newsletter — unsubscribe anytime", oneHourAgoIso, "Bulk marketing"),
        },
      ],
    },
  });
  const smtp = await startTestSmtpServer({ username: MAIL_USER, password: MAIL_PASSWORD });
  const oauth = await startTestOAuthServices({
    clientIds: { microsoft: MS_CLIENT, google: GOOGLE_CLIENT },
    googleClientSecret: GOOGLE_SECRET,
    identity: { microsoft: "owner@contoso.test", google: "owner@gmail.fixture" },
    slack: {
      token: SLACK_TOKEN,
      team: "Acme",
      user: "owner-bot",
      channels: [
        {
          id: SLACK_CHANNEL,
          name: "engineering",
          messages: [
            { ts: slackTs, user: "U0SAM", text: "Release candidate 4 is blocked on smoke tests — can you confirm?" },
            { ts: slackTs, user: "owner-bot", text: "Release note I wrote myself" },
            { ts: ((now - 1_800_000) / 1_000).toFixed(6), user: "U0LUNCH", text: "Anyone up for coffee?" },
          ],
        },
      ],
    },
  });
  oauth.mail.splice(
    0,
    oauth.mail.length,
    {
      id: "gmail-msg-1",
      from: "Grace Hopper <grace@vendor.test>",
      to: "owner@gmail.fixture",
      subject: "Release checklist approval needed today",
      date: oneHourAgoIso,
      body: "Private Gmail body never stored in watcher state.",
      folder: "inbox",
    },
    {
      id: "gmail-msg-sent",
      from: "owner@gmail.fixture",
      to: "grace@vendor.test",
      subject: "Release note sent by me",
      date: oneHourAgoIso,
      body: "Self mail",
      folder: "inbox",
    },
  );
  oauth.drive.files.splice(
    0,
    oauth.drive.files.length,
    {
      id: "drive-file-1",
      name: "release-runbook-urgent.md",
      parents: ["root"],
      mimeType: "text/markdown",
      content: "# Runbook",
      modifiedTime: oneHourAgoIso,
    },
  );

  const previousBase = process.env[TEST_BASE_ENV];
  process.env[TEST_BASE_ENV] = oauth.base;
  let offline = false;
  const credentials = new Map<string, string>();
  const host = createDesktopAccountHost({
    dataRoot,
    credentials: {
      load: async (key) => credentials.get(key) ?? null,
      save: async (key, value) => void credentials.set(key, value),
      delete: async (key) => void credentials.delete(key),
    },
    isOffline: async () => offline,
    logger: { info: () => undefined, warn: () => undefined },
  });

  t.after(async () => {
    host.dispose();
    if (previousBase === undefined) delete process.env[TEST_BASE_ENV];
    else process.env[TEST_BASE_ENV] = previousBase;
    await Promise.all([imap.close(), smtp.close(), oauth.close()]);
    await rm(root, { recursive: true, force: true });
  });

  const saveAccount = async (draft: Record<string, unknown>, secret: Record<string, string>, project = workspacePath) => {
    const saved = await host.service.run({ type: "save", draft, secret });
    assert.equal(saved.ok, true, saved.ok ? "" : saved.message);
    const accountId = saved.ok ? saved.accountId! : "";
    const enabled = await host.service.run({ type: "setProject", accountId, project, enabled: true });
    assert.equal(enabled.ok, true);
    return accountId;
  };

  const mailAccountId = await saveAccount(
    {
      kind: "mail",
      label: "Work mail",
      settings: {
        address: MAIL_USER,
        username: MAIL_USER,
        imap: { host: "127.0.0.1", port: imap.port, security: "none" },
        smtp: { host: "127.0.0.1", port: smtp.port, security: "none" },
        mailboxes: ["INBOX"],
      },
    },
    { password: MAIL_PASSWORD },
  );
  const slackAccountId = await saveAccount(
    {
      kind: "slack",
      label: "Team Slack",
      settings: { channels: [{ id: SLACK_CHANNEL, label: "engineering" }] },
    },
    { token: SLACK_TOKEN },
  );
  await host.service.run({ type: "check", accountId: slackAccountId });

  const googleAccountId = await saveAccount(
    {
      kind: "google",
      label: "Work Google",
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
    { clientSecret: GOOGLE_SECRET },
  );
  const started = await host.service.startSignIn(googleAccountId);
  assert.equal(started.state, "pending");
  if (started.state === "pending") {
    const signedIn = await completeSignInInBrowser(started.authorizeUrl);
    assert.equal(signedIn.status, 200);
  }
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const status = await host.service.signInStatus(googleAccountId);
    if (status.state === "done") break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  // An account enabled only for a different project must never be read by this room's watcher.
  await saveAccount(
    {
      kind: "slack",
      label: "Other Project Slack",
      settings: { channels: [{ id: SLACK_CHANNEL, label: "engineering" }] },
    },
    { token: SLACK_TOKEN },
    otherWorkspacePath,
  );

  const boardDir = await createRoomBoard(dataRoot, workspacePath, at(8));
  let clock = at(8, 30);
  let tickRun: (() => Promise<void> | void) | null = null;

  const accountSource = createProactiveWatcherAccountSource({
    summariesFor: host.summariesFor,
    accountConnector: host.handleAgentRequest,
  });
  assert.ok(accountSource);

  const watcher = createProactiveWatcherService({
    filePath,
    sources: [accountSource],
    summariesFor: host.summariesFor,
    timers: {
      now: () => clock,
      every: (run) => {
        tickRun = run;
        return { stop: () => undefined };
      },
    },
    deliver: (brief, room, context) =>
      deliverProactiveWatcherBrief({
        dataRoot,
        room,
        body: brief,
        ...(context?.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
        now: () => clock,
      }),
    executeAction: (action, context) =>
      executeProactiveWatcherAction({
        action,
        room: context.room,
        dataRoot,
        idempotencyKey: context.idempotencyKey,
        accountConnector: host.handleAgentRequest,
        summariesFor: host.summariesFor,
        now: () => clock,
      }),
  });

  await watcher.updateWatcher({
    enabled: true,
    intervalHours: 4,
    morningHour: 9,
    topics: ["invoice", "release"],
    room: { workspacePath, roomId: "room_briefs" },
  });

  // Set lastCheckAt so the 4-hour interval is not yet due at 08:30; ticking does nothing.
  const current = JSON.parse(await readFile(filePath, "utf8")) as ProactiveWatcherFile;
  await writeFile(filePath, JSON.stringify({ ...current, lastCheckAt: at(6, 0) }, null, 2));
  watcher.start();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal((await readTeamBoard(boardDir)).messages.get("#briefs")?.length ?? 0, 0);

  // Advance clock to 10:05 (>= 4h after 06:00 and after morningHour 09:00): timer check runs and posts one brief.
  clock = at(10, 5);
  await tickRun?.();

  const messages = (await readTeamBoard(boardDir)).messages.get("#briefs") ?? [];
  assert.equal(messages.length, 1);
  const briefBody = messages[0]!.body;
  assert.match(briefBody, /Morning brief/u);
  assert.match(briefBody, /\[Mail · Work mail\] Invoice INV-42 due today/u);
  assert.match(briefBody, /\[Slack · Team Slack\] #engineering: Release candidate 4 is blocked/u);
  assert.match(briefBody, /\[Gmail · Work Google\] Release checklist approval needed today/u);
  assert.match(briefBody, /\[Google Drive · Work Google\] Updated file: release-runbook-urgent\.md/u);
  assert.doesNotMatch(briefBody, /Weekly invoice newsletter/u, "bulk mail is filtered out");
  assert.doesNotMatch(briefBody, /Anyone up for coffee/u, "off-topic Slack noise is filtered out");
  assert.doesNotMatch(briefBody, /Other Project Slack/u, "other project's accounts are never read");

  // Nothing was sent, posted, paid, signed or deleted during the check!
  assert.equal(smtp.messages.length, 0);
  assert.equal(oauth.sent.length, 0);
  assert.equal(oauth.slackChannels.get(SLACK_CHANNEL)?.messages.length, 3);

  const persistedRaw = await readFile(filePath, "utf8");
  assert.doesNotMatch(persistedRaw, /Secret body line|Private Gmail body/u, "raw mail bodies never enter proactive-watcher.json");
  assert.doesNotMatch(persistedRaw, new RegExp(`${MAIL_PASSWORD}|${SLACK_TOKEN}|${GOOGLE_SECRET}`, "u"), "secrets never enter proactive-watcher.json");

  const persisted = JSON.parse(persistedRaw) as ProactiveWatcherFile;
  const smtpAction = persisted.pendingActions.find(
    (entry) => entry.target?.type === "account_mail" && entry.target.accountId === mailAccountId,
  );
  const slackAction = persisted.pendingActions.find(
    (entry) => entry.target?.type === "account_slack" && entry.target.accountId === slackAccountId,
  );
  const gmailAction = persisted.pendingActions.find(
    (entry) => entry.target?.type === "account_mail" && entry.target.accountId === googleAccountId,
  );
  assert.ok(smtpAction, "proposed exact SMTP reply action");
  assert.ok(slackAction, "proposed exact Slack post action");
  assert.ok(gmailAction, "proposed exact Gmail reply action");

  // While Work offline is on, approving refuses cleanly, sends nothing, and keeps the action pending.
  offline = true;
  const blockedOffline = await watcher.answerWatcherAction({ actionId: smtpAction.id, approve: true });
  assert.equal(blockedOffline.ok, false);
  assert.match(blockedOffline.message ?? "", /Work offline/iu);
  assert.equal(smtp.messages.length, 0);
  offline = false;

  // Approve SMTP send: sends exact email once and removes the pending action.
  const approvedMail = await watcher.answerWatcherAction({ actionId: smtpAction.id, approve: true });
  assert.equal(approvedMail.ok, true);
  assert.equal(approvedMail.approved, true);
  assert.equal(smtp.messages.length, 1);
  assert.deepEqual(smtp.messages[0]?.to, ["ada@acme.test"]);
  assert.match(smtp.messages[0]?.data ?? "", /Subject: Re: Invoice INV-42 due today/u);
  assert.match(smtp.messages[0]?.data ?? "", /Message-ID: <pw-[a-f0-9]{32}@fixture\.test>/u);

  // Idempotent double-approve never sends a second time.
  const duplicateMail = await watcher.answerWatcherAction({ actionId: smtpAction.id, approve: true });
  assert.equal(duplicateMail.ok, false);
  assert.equal(smtp.messages.length, 1);

  // Approve Slack post: posts exact text once to #engineering.
  const approvedSlack = await watcher.answerWatcherAction({ actionId: slackAction.id, approve: true });
  assert.equal(approvedSlack.ok, true);
  assert.equal(approvedSlack.approved, true);
  const slackPosts = oauth.slackChannels.get(SLACK_CHANNEL)?.messages ?? [];
  assert.equal(slackPosts.length, 4);
  assert.match(slackPosts[3]?.text ?? "", /Following up on U0SAM's note in #engineering/u);

  // Decline Gmail reply: removes it and sends zero Gmail messages.
  const declinedGmail = await watcher.answerWatcherAction({ actionId: gmailAction.id, approve: false });
  assert.equal(declinedGmail.ok, true);
  assert.equal(declinedGmail.approved, false);
  assert.equal(oauth.sent.length, 0);

  watcher.dispose();
});

test("pay, sign and delete requests wait for approval and refuse automatic execution; Microsoft 365 Graph and disabledSources work cleanly", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-watcher-m365-gated-1757-"));
  const dataRoot = join(root, "data");
  const workspacePath = join(root, "project");
  const filePath = join(root, "proactive-watcher.json");
  let clock = at(8, 0);
  const recentIso = new Date(at(8, 45)).toISOString();

  const oauth = await startTestOAuthServices({
    clientIds: { microsoft: MS_CLIENT, google: GOOGLE_CLIENT },
    googleClientSecret: GOOGLE_SECRET,
    identity: { microsoft: "owner@contoso.test", google: "owner@gmail.fixture" },
  });
  oauth.mail.splice(
    0,
    oauth.mail.length,
    {
      id: "m365-pay",
      from: "Billing <billing@vendor.test>",
      to: "owner@contoso.test",
      subject: "Please pay invoice INV-99 today",
      date: recentIso,
      body: "Wire instructions",
      folder: "inbox",
    },
    {
      id: "m365-sign",
      from: "Legal <legal@vendor.test>",
      to: "owner@contoso.test",
      subject: "Contract release: please sign the agreement today",
      date: recentIso,
      body: "Signature link",
      folder: "inbox",
    },
    {
      id: "m365-delete",
      from: "Ops <ops@vendor.test>",
      to: "owner@contoso.test",
      subject: "Security release: please delete old archive today",
      date: recentIso,
      body: "Cleanup notice",
      folder: "inbox",
    },
    {
      id: "m365-reply",
      from: "Lead <lead@vendor.test>",
      to: "owner@contoso.test",
      subject: "Release status check due today?",
      date: recentIso,
      body: "Status check",
      folder: "inbox",
    },
  );
  oauth.onedrive.clear();
  oauth.onedrive.set("release-plan-urgent.md", { content: "# Plan", modified: recentIso });

  t.after(async () => {
    await oauth.close();
    await rm(root, { recursive: true, force: true });
  });

  const osEncryption = {
    encrypt: async (value: string) => Buffer.from(`os:${value}`, "utf8").toString("base64"),
    decrypt: async (value: string) => Buffer.from(value, "base64").toString("utf8").slice(3),
  };
  const store = createAccountStore({ dataRoot: () => dataRoot });
  const secrets = createAccountSecretStore({
    cipher: createCredentialCipherProvider({ encryption: osEncryption }),
    filePath: join(dataRoot, "credentials.json"),
  });
  const m365Host = createOAuthAccountHost({
    store,
    secrets,
    isOffline: async () => false,
    testBase: oauth.base,
  });
  const m365Service = createOAuthAccountService({
    store,
    secrets,
    host: m365Host,
    testBase: oauth.base,
  });

  const saved = await m365Service.run({
    type: "save",
    draft: {
      kind: "microsoft365",
      label: "Contoso 365",
      projects: [workspacePath],
      settings: {
        clientId: MS_CLIENT,
        tenant: "common",
        scopes: ["Mail.Read", "Mail.Send", "Files.Read"],
      },
    },
  });
  assert.equal(saved.ok, true);
  const m365Id = saved.ok ? saved.accountId! : "";
  const signInStarted = await m365Service.startSignIn(m365Id);
  assert.equal(signInStarted.state, "pending");
  if (signInStarted.state === "pending") {
    await completeSignInInBrowser(signInStarted.authorizeUrl);
  }
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if ((await m365Service.signInStatus(m365Id)).state === "done") break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  const boardDir = await createRoomBoard(dataRoot, workspacePath, at(7, 30));
  const accountConnector = async (params: Parameters<typeof m365Host.handle>[0], binding: { workspaceKey: string; remote: boolean }) => {
    if (binding.remote) return { ok: false as const, code: "unavailable" as const, message: "Remote workspace refused." };
    return m365Host.handle(params);
  };
  const accountSource = createProactiveWatcherAccountSource({
    summariesFor: (projectKey) => m365Host.summariesFor(projectKey),
    accountConnector,
  });
  assert.ok(accountSource);

  const watcher = createProactiveWatcherService({
    filePath,
    sources: [accountSource],
    summariesFor: (projectKey) => m365Host.summariesFor(projectKey),
    timers: { now: () => clock, every: () => ({ stop: () => undefined }) },
    deliver: (brief, room, context) =>
      deliverProactiveWatcherBrief({
        dataRoot,
        room,
        body: brief,
        ...(context?.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
        now: () => clock,
      }),
    executeAction: (action, context) =>
      executeProactiveWatcherAction({
        action,
        room: context.room,
        dataRoot,
        idempotencyKey: context.idempotencyKey,
        accountConnector,
        summariesFor: (projectKey) => m365Host.summariesFor(projectKey),
        now: () => clock,
      }),
  });

  // When "accounts" is in disabledSources, Check now skips connected accounts completely.
  await watcher.updateWatcher({
    enabled: true,
    topics: ["invoice", "release"],
    disabledSources: ["accounts"],
    room: { workspacePath, roomId: "room_briefs" },
  });
  const skipped = await watcher.checkNow();
  assert.equal(skipped.sent, false);
  assert.equal(skipped.reason, "nothing-needs-attention");

  // Advance clock to morning hour (09:15) after the 08:45 messages, re-enable all sources, and run Check now.
  clock = at(9, 15);
  const reenabled = await watcher.updateWatcher({ disabledSources: [] });
  assert.equal(reenabled.file?.disabledSources, undefined);
  const checked = await watcher.checkNow();
  assert.equal(checked.sent, true, checked.reason);
  assert.deepEqual(checked.errors, []);

  const brief = (await readTeamBoard(boardDir)).messages.get("#briefs")?.[0]?.body ?? "";
  assert.match(brief, /\[Microsoft 365 · Contoso 365\] Please pay invoice INV-99 today/u);
  assert.match(brief, /\[Microsoft 365 · Contoso 365\] Contract release: please sign the agreement today/u);
  assert.match(brief, /\[Microsoft 365 · Contoso 365\] Security release: please delete old archive today/u);
  assert.match(brief, /\[OneDrive · Contoso 365\] Updated file: release-plan-urgent\.md/u);
  assert.equal(oauth.sent.length, 0, "no Graph mail sent before approval");

  const file = JSON.parse(await readFile(filePath, "utf8")) as ProactiveWatcherFile;
  const byKind = new Map(file.pendingActions.map((entry) => [entry.kind, entry]));
  assert.ok(byKind.get("pay"));
  assert.ok(byKind.get("sign"));
  assert.ok(byKind.get("delete"));
  assert.ok(byKind.get("send"));

  // Approving pay, sign, or delete never runs automatically and stays pending until declined.
  for (const gatedKind of ["pay", "sign", "delete"] as const) {
    const entry = byKind.get(gatedKind)!;
    const refused = await watcher.answerWatcherAction({ actionId: entry.id, approve: true });
    assert.equal(refused.ok, false);
    assert.match(refused.message ?? "", /cannot run on this host/u);
  }
  const afterRefused = JSON.parse(await readFile(filePath, "utf8")) as ProactiveWatcherFile;
  assert.equal(afterRefused.pendingActions.length, 4, "refused pay/sign/delete remain pending");

  // Approving the Microsoft 365 Graph send executes Mail.Send once.
  const sendEntry = byKind.get("send")!;
  const sentGraph = await watcher.answerWatcherAction({ actionId: sendEntry.id, approve: true });
  assert.equal(sentGraph.ok, true);
  assert.equal(sentGraph.approved, true);
  assert.equal(oauth.sent.length, 1);
  assert.match(
    JSON.stringify(oauth.sent[0]),
    /<pw-[a-f0-9]{32}@orvlet\.local>/u,
    "Microsoft Graph mailSend carries deterministic internetMessageId",
  );

  // Revoking the Microsoft OAuth grant reports the account error without crashing the check.
  oauth.revoke("microsoft");
  m365Host.forgetTokens(m365Id);
  clock = at(11, 30);
  await writeFile(
    filePath,
    JSON.stringify({ ...emptyProactiveWatcherFile(clock), enabled: true, topics: ["release"], room: { workspacePath, roomId: "room_briefs" } }),
  );
  const revokedCheck = await watcher.checkNow();
  assert.equal(revokedCheck.checked, true);
  assert.ok(revokedCheck.errors.some((line) => /Contoso 365/u.test(line)));

  watcher.dispose();
});

async function startDropAfterDataSmtpServer(): Promise<{
  port: number;
  received: string[];
  close(): Promise<void>;
}> {
  const received: string[] = [];
  const server = createServer((socket) => {
    socket.setEncoding("utf8");
    socket.write("220 drop.smtp.fixture ESMTP ready\r\n");
    let buffer = "";
    let inData = false;
    let dataBuf = "";
    socket.on("data", (chunk: string) => {
      if (inData) {
        dataBuf += chunk;
        const endIdx = dataBuf.indexOf("\r\n.\r\n");
        if (endIdx !== -1) {
          received.push(dataBuf.slice(0, endIdx));
          // Simulate lost 250 response / connection reset AFTER server accepted DATA!
          socket.destroy();
        }
        return;
      }
      buffer += chunk;
      while (buffer.includes("\r\n")) {
        const idx = buffer.indexOf("\r\n");
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const upper = line.toUpperCase();
        if (upper.startsWith("EHLO")) {
          socket.write("250-drop.smtp.fixture\r\n250 AUTH PLAIN\r\n");
        } else if (upper.startsWith("AUTH PLAIN")) {
          socket.write("235 2.7.0 Authentication successful\r\n");
        } else if (upper.startsWith("MAIL FROM:") || upper.startsWith("RCPT TO:")) {
          socket.write("250 2.1.0 OK\r\n");
        } else if (upper === "DATA") {
          inData = true;
          socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
        } else if (upper === "QUIT") {
          socket.write("221 Bye\r\n");
          socket.end();
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    port,
    received,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("ambiguous SMTP post-DATA drop, Slack 502 after post, and Gmail malformed 200 persist uncertain state and prevent duplicate sends", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-watcher-ambiguous-1757-"));
  const dataRoot = join(root, "data");
  const workspacePath = join(root, "project");
  const filePath = join(root, "proactive-watcher.json");
  const now = at(10, 0);
  const oneHourAgoIso = new Date(now - 3_600_000).toISOString();
  const slackTs = ((now - 1_800_000) / 1_000).toFixed(6);

  const imap = await startTestImapServer({
    username: MAIL_USER,
    password: MAIL_PASSWORD,
    mailboxes: {
      INBOX: [
        {
          uid: 301,
          from: { name: "Billing", address: "billing@acme.test" },
          to: MAIL_USER,
          subject: "Invoice INV-777 due today?",
          internalDate: imapInternalDate(oneHourAgoIso),
          raw: rfc822("Billing <billing@acme.test>", "Invoice INV-777 due today?", oneHourAgoIso, "Confirm receipt"),
        },
      ],
    },
  });
  const dropSmtp = await startDropAfterDataSmtpServer();
  const oauth = await startTestOAuthServices({
    clientIds: { microsoft: MS_CLIENT, google: GOOGLE_CLIENT },
    googleClientSecret: GOOGLE_SECRET,
    identity: { microsoft: "owner@contoso.test", google: "owner@gmail.fixture" },
    slack: {
      token: SLACK_TOKEN,
      team: "Acme",
      user: "owner-bot",
      channels: [
        {
          id: SLACK_CHANNEL,
          name: "engineering",
          messages: [{ ts: slackTs, user: "U0PEER", text: "Release blocker on staging — can you confirm?" }],
        },
      ],
    },
  });
  oauth.mail.splice(0, oauth.mail.length, {
    id: "gmail-ambig-1",
    from: "Partner <partner@vendor.test>",
    to: "owner@gmail.fixture",
    subject: "Release signoff needed today?",
    date: oneHourAgoIso,
    body: "Please confirm",
    folder: "inbox",
  });

  const previousBase = process.env[TEST_BASE_ENV];
  process.env[TEST_BASE_ENV] = oauth.base;

  let faultMode: "none" | "slack_502_after_commit" | "gmail_malformed_200_after_commit" = "none";
  const faultyFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const realResponse = await fetch(input, init);
    if (faultMode === "slack_502_after_commit" && url.includes("/slack/chat.postMessage")) {
      return new Response("upstream gateway timeout after commit", { status: 502 });
    }
    if (faultMode === "gmail_malformed_200_after_commit" && url.includes("/gmail/v1/users/me/messages/send")) {
      return new Response("{truncated-json", { status: 200, headers: { "content-type": "application/json" } });
    }
    return realResponse;
  };

  const secrets = new Map<string, string>();
  const host = createDesktopAccountHost({
    dataRoot,
    credentials: {
      load: async (key) => secrets.get(key) ?? null,
      save: async (key, value) => {
        secrets.set(key, value);
      },
      delete: async (key) => {
        secrets.delete(key);
      },
    },
    fetch: faultyFetch,
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });

  t.after(async () => {
    host.dispose();
    if (previousBase === undefined) delete process.env[TEST_BASE_ENV];
    else process.env[TEST_BASE_ENV] = previousBase;
    await imap.close();
    await dropSmtp.close();
    await oauth.close();
    await rm(root, { recursive: true, force: true });
  });

  const saveAndEnable = async (draft: Record<string, unknown>, secret: Record<string, string>) => {
    const saved = await host.service.run({ type: "save", draft, secret });
    assert.equal(saved.ok, true);
    const id = saved.ok ? saved.accountId! : "";
    await host.service.run({ type: "setProject", accountId: id, project: workspacePath, enabled: true });
    return id;
  };

  const mailId = await saveAndEnable(
    {
      kind: "mail",
      label: "Drop SMTP Mail",
      settings: {
        address: MAIL_USER,
        username: MAIL_USER,
        imap: { host: "127.0.0.1", port: imap.port, security: "none" },
        smtp: { host: "127.0.0.1", port: dropSmtp.port, security: "none" },
        mailboxes: ["INBOX"],
      },
    },
    { password: MAIL_PASSWORD },
  );
  // Note: Slack is intentionally NOT checked via button first; slack_history resolves and pins identity!
  const slackId = await saveAndEnable(
    {
      kind: "slack",
      label: "Unchecked Slack",
      settings: { channels: [{ id: SLACK_CHANNEL, label: "engineering" }] },
    },
    { token: SLACK_TOKEN },
  );
  const googleId = await saveAndEnable(
    {
      kind: "google",
      label: "Ambiguous Gmail",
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
    { clientSecret: GOOGLE_SECRET },
  );
  const signIn = await host.service.startSignIn(googleId);
  if (signIn.state === "pending") await completeSignInInBrowser(signIn.authorizeUrl);
  for (let i = 0; i < 100; i += 1) {
    if ((await host.service.signInStatus(googleId)).state === "done") break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  await createRoomBoard(dataRoot, workspacePath, at(8));
  const accountSource = createProactiveWatcherAccountSource({
    summariesFor: host.summariesFor,
    accountConnector: host.handleAgentRequest,
  })!;
  const watcher = createProactiveWatcherService({
    filePath,
    sources: [accountSource],
    summariesFor: host.summariesFor,
    timers: { now: () => now, every: () => ({ stop: () => undefined }) },
    deliver: (brief, room, context) =>
      deliverProactiveWatcherBrief({
        dataRoot,
        room,
        body: brief,
        ...(context?.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
        now: () => now,
      }),
    executeAction: (action, context) =>
      executeProactiveWatcherAction({
        action,
        room: context.room,
        dataRoot,
        idempotencyKey: context.idempotencyKey,
        accountConnector: host.handleAgentRequest,
        summariesFor: host.summariesFor,
        now: () => now,
      }),
  });

  await watcher.updateWatcher({
    enabled: true,
    topics: ["invoice", "release"],
    room: { workspacePath, roomId: "room_briefs" },
  });
  const check = await watcher.checkNow();
  assert.equal(check.sent, true, check.reason);

  const initialView = await watcher.getWatcher();
  const actions = initialView.file!.pendingActions;
  const smtpAct = actions.find((a) => a.target?.type === "account_mail" && a.target.accountId === mailId)!;
  const slackAct = actions.find((a) => a.target?.type === "account_slack" && a.target.accountId === slackId)!;
  const gmailAct = actions.find((a) => a.target?.type === "account_mail" && a.target.accountId === googleId)!;
  assert.ok(smtpAct && slackAct && gmailAct);

  // Unchecked Slack resolved & pinned actual team/user identity during slack_history!
  assert.equal(slackAct.target?.type === "account_slack" ? slackAct.target.accountIdentity : "", "Acme / owner-bot");
  assert.equal(initialView.actionStatuses?.[slackAct.id]?.senderIdentity, "Acme / owner-bot");
  assert.equal(initialView.actionStatuses?.[smtpAct.id]?.senderIdentity, MAIL_USER);
  assert.equal(initialView.actionStatuses?.[gmailAct.id]?.senderIdentity, "owner@gmail.fixture");

  // 1. SMTP drops after DATA: message reached server once, watcher marks uncertain and blocks retry.
  const smtpFirst = await watcher.answerWatcherAction({ actionId: smtpAct.id, approve: true });
  assert.equal(smtpFirst.ok, false);
  assert.match(smtpFirst.message ?? "", /automatic retry is blocked/u);
  assert.equal(dropSmtp.received.length, 1);
  assert.match(dropSmtp.received[0]!, /Message-ID: <pw-[a-f0-9]{32}@fixture\.test>/u);

  const smtpSecond = await watcher.answerWatcherAction({ actionId: smtpAct.id, approve: true });
  assert.equal(smtpSecond.ok, false);
  assert.equal(dropSmtp.received.length, 1, "SMTP retry after post-DATA drop must not re-send");

  // 2. Slack returns 502 after server committed chat.postMessage: watcher marks uncertain and blocks retry even after network recovers.
  faultMode = "slack_502_after_commit";
  const slackFirst = await watcher.answerWatcherAction({ actionId: slackAct.id, approve: true });
  assert.equal(slackFirst.ok, false);
  assert.match(slackFirst.message ?? "", /automatic retry is blocked/u);
  assert.equal(oauth.slackChannels.get(SLACK_CHANNEL)?.messages.length, 2, "Slack post reached server once");

  faultMode = "none";
  const slackSecond = await watcher.answerWatcherAction({ actionId: slackAct.id, approve: true });
  assert.equal(slackSecond.ok, false);
  assert.equal(oauth.slackChannels.get(SLACK_CHANNEL)?.messages.length, 2, "Slack retry after 502 must not double-post");

  // 3. Gmail returns malformed 200 after server committed messages/send: watcher marks uncertain and blocks retry.
  faultMode = "gmail_malformed_200_after_commit";
  const gmailFirst = await watcher.answerWatcherAction({ actionId: gmailAct.id, approve: true });
  assert.equal(gmailFirst.ok, false);
  assert.match(gmailFirst.message ?? "", /automatic retry is blocked/u);
  assert.equal(oauth.sent.length, 1);
  assert.match(String(oauth.sent[0]?.raw), /Message-ID: <pw-[a-f0-9]{32}@gmail\.fixture>/u);

  faultMode = "none";
  const gmailSecond = await watcher.answerWatcherAction({ actionId: gmailAct.id, approve: true });
  assert.equal(gmailSecond.ok, false);
  assert.equal(oauth.sent.length, 1, "Gmail retry after malformed 200 must not double-send");

  const uncertainView = await watcher.getWatcher();
  for (const act of [smtpAct, slackAct, gmailAct]) {
    assert.equal(uncertainView.actionStatuses?.[act.id]?.canApprove, false);
    assert.match(uncertainView.actionStatuses?.[act.id]?.warning ?? "", /automatic retry is blocked/u);
  }

  watcher.dispose();
});

test("rejects stale workspace/room bindings (including identical workspacePath with different workspaceIdentity) and stale sender account identity/revision while allowing routine OAuth token refresh", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-watcher-staleness-1757-"));
  const dataRoot = join(root, "data");
  const sharedCheckoutPath = join(root, "shared-checkout");
  const filePath = join(root, "proactive-watcher.json");
  const now = at(9, 20);
  const oneHourAgoIso = new Date(now - 3_600_000).toISOString();
  const slackTs = ((now - 1_500_000) / 1_000).toFixed(6);

  const imap = await startTestImapServer({
    username: MAIL_USER,
    password: MAIL_PASSWORD,
    mailboxes: {
      INBOX: [
        {
          uid: 401,
          from: { name: "Vendor", address: "vendor@acme.test" },
          to: MAIL_USER,
          subject: "Invoice INV-888 due today?",
          internalDate: imapInternalDate(oneHourAgoIso),
          raw: rfc822("Vendor <vendor@acme.test>", "Invoice INV-888 due today?", oneHourAgoIso, "Confirm"),
        },
      ],
    },
  });
  const smtp = await startTestSmtpServer({ username: MAIL_USER, password: MAIL_PASSWORD });
  const oauth = await startTestOAuthServices({
    clientIds: { microsoft: MS_CLIENT, google: GOOGLE_CLIENT },
    googleClientSecret: GOOGLE_SECRET,
    identity: { microsoft: "owner@contoso.test", google: "owner@gmail.fixture" },
    slack: {
      token: SLACK_TOKEN,
      team: "Acme",
      user: "owner-bot",
      channels: [
        {
          id: SLACK_CHANNEL,
          name: "engineering",
          messages: [{ ts: slackTs, user: "U0DEV", text: "Release deploy check needed today?" }],
        },
      ],
    },
  });
  oauth.mail.splice(0, oauth.mail.length, {
    id: "gmail-stale-1",
    from: "Ops <ops@vendor.test>",
    to: "owner@gmail.fixture",
    subject: "Release approval check due today?",
    date: oneHourAgoIso,
    body: "Approve?",
    folder: "inbox",
  });

  const previousBase = process.env[TEST_BASE_ENV];
  process.env[TEST_BASE_ENV] = oauth.base;

  const secrets = new Map<string, string>();
  const host = createDesktopAccountHost({
    dataRoot,
    credentials: {
      load: async (key) => secrets.get(key) ?? null,
      save: async (key, value) => {
        secrets.set(key, value);
      },
      delete: async (key) => {
        secrets.delete(key);
      },
    },
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });

  t.after(async () => {
    host.dispose();
    if (previousBase === undefined) delete process.env[TEST_BASE_ENV];
    else process.env[TEST_BASE_ENV] = previousBase;
    await imap.close();
    await smtp.close();
    await oauth.close();
    await rm(root, { recursive: true, force: true });
  });

  // Two distinct workspace identities sharing the EXACT same workspacePath and roomId ("room_briefs")!
  const alphaWorkspace = { workspacePath: sharedCheckoutPath, workspaceIdentity: "worktree:alpha" };
  const betaWorkspace = { workspacePath: sharedCheckoutPath, workspaceIdentity: "worktree:beta" };
  for (const ws of [alphaWorkspace, betaWorkspace]) {
    const dir = teamBoardDir(dataRoot, ws);
    await commitTeamBoardEvents(
      dir,
      { name: "user" },
      [
        { type: "room.created", room: { id: "room_briefs", slug: "briefs", title: "Briefs" } },
        { type: "room.created", room: { id: "room_other", slug: "other", title: "Other" } },
      ],
      () => at(8),
      teamBoardWorkspaceKey(ws),
    );
  }

  const saveAccountBoth = async (draft: Record<string, unknown>, secret: Record<string, string>) => {
    const saved = await host.service.run({ type: "save", draft, secret });
    assert.equal(saved.ok, true);
    const id = saved.ok ? saved.accountId! : "";
    await host.service.run({ type: "setProject", accountId: id, project: "worktree:alpha", enabled: true });
    await host.service.run({ type: "setProject", accountId: id, project: "worktree:beta", enabled: true });
    return id;
  };

  const mailId = await saveAccountBoth(
    {
      kind: "mail",
      label: "Shared Mail",
      settings: {
        address: MAIL_USER,
        username: MAIL_USER,
        imap: { host: "127.0.0.1", port: imap.port, security: "none" },
        smtp: { host: "127.0.0.1", port: smtp.port, security: "none" },
        mailboxes: ["INBOX"],
      },
    },
    { password: MAIL_PASSWORD },
  );
  const slackId = await saveAccountBoth(
    {
      kind: "slack",
      label: "Shared Slack",
      settings: { channels: [{ id: SLACK_CHANNEL, label: "engineering" }] },
    },
    { token: SLACK_TOKEN },
  );
  await host.service.run({ type: "check", accountId: slackId });

  const googleId = await saveAccountBoth(
    {
      kind: "google",
      label: "Shared Google",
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
    { clientSecret: GOOGLE_SECRET },
  );
  const started = await host.service.startSignIn(googleId);
  if (started.state === "pending") await completeSignInInBrowser(started.authorizeUrl);
  for (let i = 0; i < 100; i += 1) {
    if ((await host.service.signInStatus(googleId)).state === "done") break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  let watcherClock = now;
  const accountSource = createProactiveWatcherAccountSource({
    summariesFor: host.summariesFor,
    accountConnector: host.handleAgentRequest,
  })!;
  const watcher = createProactiveWatcherService({
    filePath,
    sources: [accountSource],
    summariesFor: host.summariesFor,
    timers: { now: () => watcherClock, every: () => ({ stop: () => undefined }) },
    deliver: (brief, room, context) =>
      deliverProactiveWatcherBrief({
        dataRoot,
        room,
        body: brief,
        ...(context?.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
        now: () => watcherClock,
      }),
    executeAction: (action, context) =>
      executeProactiveWatcherAction({
        action,
        room: context.room,
        dataRoot,
        idempotencyKey: context.idempotencyKey,
        accountConnector: host.handleAgentRequest,
        summariesFor: host.summariesFor,
        now: () => watcherClock,
      }),
  });

  await watcher.updateWatcher({
    enabled: true,
    topics: ["invoice", "release"],
    room: { ...alphaWorkspace, roomId: "room_briefs" },
  });
  const checked = await watcher.checkNow();
  assert.equal(checked.sent, true, checked.reason);

  const actions = (await watcher.getWatcher()).file!.pendingActions;
  const smtpAct = actions.find((a) => a.target?.type === "account_mail" && a.target.accountId === mailId)!;
  const slackAct = actions.find((a) => a.target?.type === "account_slack" && a.target.accountId === slackId)!;
  const gmailAct = actions.find((a) => a.target?.type === "account_mail" && a.target.accountId === googleId)!;

  // 1. Switch to identical workspacePath + identical roomId, but DIFFERENT workspaceIdentity ("worktree:beta"):
  await watcher.updateWatcher({ room: { ...betaWorkspace, roomId: "room_briefs" } });
  const betaView = await watcher.getWatcher();
  assert.equal(betaView.actionStatuses?.[smtpAct.id]?.canApprove, false);
  assert.match(betaView.actionStatuses?.[smtpAct.id]?.warning ?? "", /worktree:alpha · room_briefs/u);

  const rejectedBeta = await watcher.answerWatcherAction({ actionId: smtpAct.id, approve: true });
  assert.equal(rejectedBeta.ok, false);
  assert.match(rejectedBeta.message ?? "", /workspace or Work chat room changed/u);
  assert.equal(smtp.messages.length, 0);

  // 2. Switch to same workspaceIdentity ("worktree:alpha") but different roomId ("room_other"):
  await watcher.updateWatcher({ room: { ...alphaWorkspace, roomId: "room_other" } });
  const rejectedRoom = await watcher.answerWatcherAction({ actionId: smtpAct.id, approve: true });
  assert.equal(rejectedRoom.ok, false);
  assert.equal(smtp.messages.length, 0);

  // Switch back to originating room ("worktree:alpha" + "room_briefs"):
  await watcher.updateWatcher({ room: { ...alphaWorkspace, roomId: "room_briefs" } });
  assert.equal((await watcher.getWatcher()).actionStatuses?.[smtpAct.id]?.canApprove, true);

  // 3. Routine OAuth access-token refresh + refreshToken rotation on a cold host keeps revision stable and succeeds!
  const refreshedHost = createDesktopAccountHost({
    dataRoot,
    credentials: {
      load: async (key) => secrets.get(key) ?? null,
      save: async (key, value) => {
        secrets.set(key, value);
      },
      delete: async (key) => {
        secrets.delete(key);
      },
    },
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => refreshedHost.dispose());
  const refreshWatcher = createProactiveWatcherService({
    filePath,
    summariesFor: refreshedHost.summariesFor,
    timers: { now: () => watcherClock, every: () => ({ stop: () => undefined }) },
    executeAction: (action, context) =>
      executeProactiveWatcherAction({
        action,
        room: context.room,
        dataRoot,
        idempotencyKey: context.idempotencyKey,
        accountConnector: refreshedHost.handleAgentRequest,
        summariesFor: refreshedHost.summariesFor,
        now: () => watcherClock,
      }),
  });
  t.after(() => refreshWatcher.dispose());
  const secretsBeforeRefresh = new Map(secrets);
  const gmailApproved = await refreshWatcher.answerWatcherAction({ actionId: gmailAct.id, approve: true });
  assert.equal(gmailApproved.ok, true, gmailApproved.message);
  assert.equal(oauth.sent.length, 1);
  assert.notDeepEqual(
    [...secrets.entries()],
    [...secretsBeforeRefresh.entries()],
    "cold OAuth token cache refreshed accessToken and rotated refreshToken without invalidating pinned revision",
  );

  // 4. Mail sender address change is surfaced in actionStatuses and rejected before SMTP connect!
  await host.service.run({
    type: "save",
    accountId: mailId,
    draft: {
      kind: "mail",
      label: "Shared Mail",
      settings: {
        address: "alias@fixture.test",
        username: MAIL_USER,
        imap: { host: "127.0.0.1", port: imap.port, security: "none" },
        smtp: { host: "127.0.0.1", port: smtp.port, security: "none" },
        mailboxes: ["INBOX"],
      },
    },
  });
  const changedSenderView = await watcher.getWatcher();
  assert.equal(changedSenderView.actionStatuses?.[smtpAct.id]?.senderIdentity, "alias@fixture.test");
  assert.equal(changedSenderView.actionStatuses?.[smtpAct.id]?.pinnedIdentity, MAIL_USER);
  assert.equal(changedSenderView.actionStatuses?.[smtpAct.id]?.canApprove, false);
  const rejectedChangedAddress = await watcher.answerWatcherAction({ actionId: smtpAct.id, approve: true });
  assert.equal(rejectedChangedAddress.ok, false);
  assert.match(rejectedChangedAddress.message ?? "", /sender identity .* changed/iu);
  assert.equal(smtp.messages.length, 0);

  // Even when address is restored to MAIL_USER, changing password (credential revision change) rejects stale approval!
  await host.service.run({
    type: "save",
    accountId: mailId,
    draft: {
      kind: "mail",
      label: "Shared Mail",
      settings: {
        address: MAIL_USER,
        username: MAIL_USER,
        imap: { host: "127.0.0.1", port: imap.port, security: "none" },
        smtp: { host: "127.0.0.1", port: smtp.port, security: "none" },
        mailboxes: ["INBOX"],
      },
    },
    secret: { password: "rotated-password-value-999" },
  });
  const rejectedChangedPassword = await watcher.answerWatcherAction({ actionId: smtpAct.id, approve: true });
  assert.equal(rejectedChangedPassword.ok, false);
  assert.match(rejectedChangedPassword.message ?? "", /configuration or credentials .* changed/iu);
  assert.equal(smtp.messages.length, 0);

  // 5. Rotating Slack token clears cached account.identity and rejects stale Slack approval before posting!
  const slackSaved = await host.service.run({
    type: "save",
    accountId: slackId,
    draft: {
      kind: "slack",
      label: "Shared Slack",
      settings: { channels: [{ id: SLACK_CHANNEL, label: "engineering" }] },
    },
    secret: { token: "xoxb-rotated-other-workspace-token" },
  });
  assert.equal(slackSaved.ok, true);
  const slackViewAccount = slackSaved.state.accounts.find((entry) => entry.account.id === slackId)?.account;
  assert.equal(slackViewAccount?.identity, undefined, "rotating Slack token clears stale cached identity");

  const rejectedSlack = await watcher.answerWatcherAction({ actionId: slackAct.id, approve: true });
  assert.equal(rejectedSlack.ok, false);
  assert.equal(oauth.slackChannels.get(SLACK_CHANNEL)?.messages.length, 1, "stale Slack approval never posts");

  watcher.dispose();
});

test("account/credential TOCTOU changes between summariesFor and accountConnector dispatch fail closed with conflict and runtime request validation rejects malformed params", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-proactive-toctou-"));
  const dataRoot = join(root, "data");
  const workspacePath = join(root, "work");
  const filePath = join(root, "proactive-watcher.json");
  const now = at(10);
  const recentIso = new Date(now - 20 * 60_000).toISOString();
  const slackTs = ((now - 600_000) / 1_000).toFixed(6);

  const imap = await startTestImapServer({
    username: MAIL_USER,
    password: MAIL_PASSWORD,
    mailboxes: {
      INBOX: [
        {
          uid: 501,
          from: { name: "Vendor", address: "billing@vendor.test" },
          to: MAIL_USER,
          subject: "Invoice #777 due today?",
          internalDate: imapInternalDate(recentIso),
          raw: rfc822("Vendor <billing@vendor.test>", "Invoice #777 due today?", recentIso, "Please confirm invoice #777?"),
        },
      ],
    },
  });
  const smtp = await startTestSmtpServer({ username: MAIL_USER, password: MAIL_PASSWORD });
  const oauth = await startTestOAuthServices({
    clientIds: { microsoft: MS_CLIENT, google: GOOGLE_CLIENT },
    googleClientSecret: GOOGLE_SECRET,
    identity: { microsoft: "owner@contoso.test", google: "owner@gmail.fixture" },
    slack: {
      token: SLACK_TOKEN,
      team: "Acme",
      user: "owner-bot",
      channels: [
        {
          id: SLACK_CHANNEL,
          name: "engineering",
          messages: [{ ts: slackTs, user: "U0DEV", text: "Invoice #777 release check needed today?" }],
        },
      ],
    },
  });

  const previousBase = process.env[TEST_BASE_ENV];
  process.env[TEST_BASE_ENV] = oauth.base;

  const secretsMap = new Map<string, string>();
  const desktopHost = createDesktopAccountHost({
    dataRoot,
    credentials: {
      load: async (key) => secretsMap.get(key) ?? null,
      save: async (key, value) => {
        secretsMap.set(key, value);
      },
      delete: async (key) => {
        secretsMap.delete(key);
      },
    },
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });

  t.after(async () => {
    desktopHost.dispose();
    if (previousBase === undefined) delete process.env[TEST_BASE_ENV];
    else process.env[TEST_BASE_ENV] = previousBase;
    await imap.close();
    await smtp.close();
    await oauth.close();
    await rm(root, { recursive: true, force: true });
  });

  await createRoomBoard(dataRoot, workspacePath, at(8));

  const saveDesktopAccount = async (draft: Record<string, unknown>, secret: Record<string, string>) => {
    const saved = await desktopHost.service.run({ type: "save", draft, secret });
    assert.equal(saved.ok, true);
    const id = saved.ok ? saved.accountId! : "";
    await desktopHost.service.run({ type: "setProject", accountId: id, project: workspacePath, enabled: true });
    return id;
  };

  const mailId = await saveDesktopAccount(
    {
      kind: "mail",
      label: "TOCTOU Mail",
      settings: {
        address: MAIL_USER,
        username: MAIL_USER,
        imap: { host: "127.0.0.1", port: imap.port, security: "none" },
        smtp: { host: "127.0.0.1", port: smtp.port, security: "none" },
        mailboxes: ["INBOX"],
      },
    },
    { password: MAIL_PASSWORD },
  );
  const slackId = await saveDesktopAccount(
    {
      kind: "slack",
      label: "TOCTOU Slack",
      settings: { channels: [{ id: SLACK_CHANNEL, label: "engineering" }] },
    },
    { token: SLACK_TOKEN },
  );
  await desktopHost.service.run({ type: "check", accountId: slackId });

  // Runtime schema validation rejects malformed requests on AccountConnectorsService before touching network.
  const malformedDesktopResp = await desktopHost.handleAgentRequest(
    {
      requestId: "bad-req-1",
      sessionId: "proactive-watcher",
      workspace: { workspacePath, workspaceKey: workspacePath },
      account: mailId,
      expectedSenderIdentity: "bad\ninjection@fixture.test",
      call: {
        tool: "write",
        request: { operation: "mail_send", to: ["billing@vendor.test"], subject: "Re", body: "Body" },
      },
    },
    { workspaceKey: workspacePath, remote: false },
  );
  assert.equal(malformedDesktopResp.ok, false);
  if (!malformedDesktopResp.ok) assert.equal(malformedDesktopResp.code, "invalid");
  assert.equal(smtp.messages.length, 0);

  let afterExecuteSummariesHook: (() => Promise<void>) | null = null;
  const hookedExecuteSummaries = async (projectKey: string) => {
    const summaries = await desktopHost.summariesFor(projectKey);
    if (afterExecuteSummariesHook) {
      const hook = afterExecuteSummariesHook;
      afterExecuteSummariesHook = null;
      await hook();
    }
    return summaries;
  };

  const accountSource = createProactiveWatcherAccountSource({
    summariesFor: desktopHost.summariesFor,
    accountConnector: desktopHost.handleAgentRequest,
  })!;
  const watcher = createProactiveWatcherService({
    filePath,
    sources: [accountSource],
    summariesFor: desktopHost.summariesFor,
    timers: { now: () => now, every: () => ({ stop: () => undefined }) },
    deliver: (brief, room, context) =>
      deliverProactiveWatcherBrief({
        dataRoot,
        room,
        body: brief,
        ...(context?.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
        now: () => now,
      }),
    executeAction: (action, context) =>
      executeProactiveWatcherAction({
        action,
        room: context.room,
        dataRoot,
        idempotencyKey: context.idempotencyKey,
        accountConnector: desktopHost.handleAgentRequest,
        summariesFor: hookedExecuteSummaries,
        now: () => now,
      }),
  });
  t.after(() => watcher.dispose());

  await watcher.updateWatcher({
    enabled: true,
    topics: ["invoice"],
    room: { workspacePath, roomId: "room_briefs" },
  });
  const checked = await watcher.checkNow();
  assert.equal(checked.sent, true, checked.reason);

  const pending = (await watcher.getWatcher()).file!.pendingActions;
  const mailAct = pending.find((entry) => entry.target?.type === "account_mail" && entry.target.accountId === mailId)!;
  const slackAct = pending.find((entry) => entry.target?.type === "account_slack" && entry.target.accountId === slackId)!;
  assert.ok(mailAct && slackAct);

  // 1. TOCTOU password mutation AFTER summariesFor passes inside executeProactiveWatcherAction:
  // handleAgentRequest catches expectedRevision mismatch against loaded secret snapshot -> conflict, 0 sends, clean rollback!
  afterExecuteSummariesHook = async () => {
    await desktopHost.service.run({
      type: "save",
      accountId: mailId,
      draft: {
        kind: "mail",
        label: "TOCTOU Mail",
        settings: {
          address: MAIL_USER,
          username: MAIL_USER,
          imap: { host: "127.0.0.1", port: imap.port, security: "none" },
          smtp: { host: "127.0.0.1", port: smtp.port, security: "none" },
          mailboxes: ["INBOX"],
        },
      },
      secret: { password: "rotated-secret-value-888" },
    });
  };
  const passwordRace = await watcher.answerWatcherAction({ actionId: mailAct.id, approve: true });
  assert.equal(passwordRace.ok, false);
  assert.match(passwordRace.message ?? "", /configuration or credentials .* changed/iu);
  assert.equal(smtp.messages.length, 0);
  // Definite pre-send conflict rolls back in_flight (not stuck in uncertain).
  assert.equal((await watcher.getWatcher()).file?.pendingActions.find((a) => a.id === mailAct.id)?.dispatch, undefined);

  // Restore original mail password so preflight passes again, then mutate sender address in the TOCTOU window!
  await desktopHost.service.run({
    type: "save",
    accountId: mailId,
    draft: {
      kind: "mail",
      label: "TOCTOU Mail",
      settings: {
        address: MAIL_USER,
        username: MAIL_USER,
        imap: { host: "127.0.0.1", port: imap.port, security: "none" },
        smtp: { host: "127.0.0.1", port: smtp.port, security: "none" },
        mailboxes: ["INBOX"],
      },
    },
    secret: { password: MAIL_PASSWORD },
  });
  afterExecuteSummariesHook = async () => {
    await desktopHost.service.run({
      type: "save",
      accountId: mailId,
      draft: {
        kind: "mail",
        label: "TOCTOU Mail",
        settings: {
          address: "other@fixture.test",
          username: MAIL_USER,
          imap: { host: "127.0.0.1", port: imap.port, security: "none" },
          smtp: { host: "127.0.0.1", port: smtp.port, security: "none" },
          mailboxes: ["INBOX"],
        },
      },
      secret: { password: MAIL_PASSWORD },
    });
  };
  const senderRace = await watcher.answerWatcherAction({ actionId: mailAct.id, approve: true });
  assert.equal(senderRace.ok, false);
  assert.match(senderRace.message ?? "", /sender identity .* changed/iu);
  assert.equal(smtp.messages.length, 0);

  // 2. TOCTOU Slack token mutation AFTER summariesFor passes -> handleAgentRequest rejects with conflict, 0 posts!
  const initialSlackCount = oauth.slackChannels.get(SLACK_CHANNEL)?.messages.length ?? 0;
  afterExecuteSummariesHook = async () => {
    secretsMap.set(`account-connector:${slackId}`, JSON.stringify({ token: "xoxb-mid-flight-rotated-token" }));
  };
  const slackRace = await watcher.answerWatcherAction({ actionId: slackAct.id, approve: true });
  assert.equal(slackRace.ok, false);
  assert.match(slackRace.message ?? "", /configuration or credentials .* changed/iu);
  assert.equal(oauth.slackChannels.get(SLACK_CHANNEL)?.messages.length, initialSlackCount);

  // 3. OAuth createAccountConnectorsHost (Microsoft 365): TOCTOU mutation between summariesFor and host.handle + runtime validation.
  const oauthRoot = join(root, "oauth-host");
  const osEncryption = {
    encrypt: async (value: string) => Buffer.from(`os:${value}`, "utf8").toString("base64"),
    decrypt: async (value: string) => Buffer.from(value, "base64").toString("utf8").slice(3),
  };
  const oauthStore = createAccountStore({ dataRoot: () => oauthRoot });
  const oauthSecrets = createAccountSecretStore({
    cipher: createCredentialCipherProvider({ encryption: osEncryption }),
    filePath: join(oauthRoot, "credentials.json"),
  });
  let outboundWrites = 0;
  const wrappedFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/sendMail")) outboundWrites += 1;
    return fetch(input, init);
  };
  const m365Host = createOAuthAccountHost({
    store: oauthStore,
    secrets: oauthSecrets,
    isOffline: async () => false,
    fetch: wrappedFetch,
    testBase: oauth.base,
  });
  const m365Service = createOAuthAccountService({
    store: oauthStore,
    secrets: oauthSecrets,
    host: m365Host,
    testBase: oauth.base,
  });
  const savedM365 = await m365Service.run({
    type: "save",
    draft: {
      kind: "microsoft365",
      label: "TOCTOU 365",
      projects: [workspacePath],
      settings: { clientId: MS_CLIENT, tenant: "common", scopes: ["Mail.Read", "Mail.Send"] },
    },
  });
  assert.equal(savedM365.ok, true);
  const m365Id = savedM365.ok ? savedM365.accountId! : "";
  const signInM365 = await m365Service.startSignIn(m365Id);
  if (signInM365.state === "pending") await completeSignInInBrowser(signInM365.authorizeUrl);
  for (let i = 0; i < 100; i += 1) {
    if ((await m365Service.signInStatus(m365Id)).state === "done") break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  const m365Summary = (await m365Host.summariesFor(workspacePath)).find((s) => s.id === m365Id)!;
  assert.ok(m365Summary.senderIdentity && m365Summary.revision);

  // Malformed runtime params fail closed with code: "invalid"
  const badOAuthResp = await m365Host.handle({
    requestId: "bad-oauth-1",
    sessionId: "proactive-watcher",
    workspace: { workspacePath, workspaceKey: workspacePath },
    account: m365Id,
    expectedRevision: "bad\nrevision",
    call: {
      tool: "write",
      request: { operation: "mail_send", to: ["finance@contoso.test"], subject: "Re", body: "Body" },
    },
  });
  assert.equal(badOAuthResp.ok, false);
  if (!badOAuthResp.ok) assert.equal(badOAuthResp.code, "invalid");
  assert.equal(outboundWrites, 0);

  // Mutate account settings (loginHint) after summary snapshot -> expectedRevision conflict before any sendMail!
  await m365Service.run({
    type: "save",
    accountId: m365Id,
    draft: {
      kind: "microsoft365",
      label: "TOCTOU 365",
      projects: [workspacePath],
      settings: {
        clientId: MS_CLIENT,
        tenant: "common",
        loginHint: "changed-user@contoso.test",
        scopes: ["Mail.Read", "Mail.Send"],
      },
    },
  });
  const m365Conflict = await m365Host.handle({
    requestId: "req-oauth-conflict",
    sessionId: "proactive-watcher",
    workspace: { workspacePath, workspaceKey: workspacePath },
    account: m365Id,
    expectedSenderIdentity: m365Summary.senderIdentity,
    expectedRevision: m365Summary.revision,
    call: {
      tool: "write",
      request: { operation: "mail_send", to: ["finance@contoso.test"], subject: "Re", body: "Body" },
    },
  });
  assert.equal(m365Conflict.ok, false);
  if (!m365Conflict.ok) assert.equal(m365Conflict.code, "conflict");
  assert.equal(outboundWrites, 0);
});

test("OAuth re-sign-in and grant-to-identity coherence: changes revision on reauthorization, survives routine rotation, and blocks identity A from sending with B credentials in both server and services hosts", async (t) => {
  const waitUntil = async (predicate: () => Promise<boolean>, label: string) => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (await predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out waiting for ${label}`);
  };
  const root = await mkdtemp(join(tmpdir(), "orvlet-oauth-grant-coherence-"));
  const dataRoot = join(root, "data");
  const workspacePath = join(root, "work");
  const liveIdentity = { microsoft: "alice@contoso.test", google: "alice@gmail.fixture" };

  const oauth = await startTestOAuthServices({
    clientIds: { microsoft: MS_CLIENT, google: GOOGLE_CLIENT },
    googleClientSecret: GOOGLE_SECRET,
    identity: liveIdentity,
    slack: { token: SLACK_TOKEN, team: "Acme", user: "bot", channels: [{ id: SLACK_CHANNEL, name: "eng", messages: [] }] },
    mail: [],
    drive: [],
    onedrive: [],
  });
  const previousEnv = process.env.ORVLET_ACCOUNT_CONNECTORS_TEST_API_BASE_URL;
  process.env.ORVLET_ACCOUNT_CONNECTORS_TEST_API_BASE_URL = oauth.base;
  t.after(async () => {
    if (previousEnv === undefined) delete process.env.ORVLET_ACCOUNT_CONNECTORS_TEST_API_BASE_URL;
    else process.env.ORVLET_ACCOUNT_CONNECTORS_TEST_API_BASE_URL = previousEnv;
    await oauth.close();
  });

  // ── 1. Desktop/Server Host (Google; Desktop Microsoft 365 is not wired) ──
  const serverSecrets = new Map<string, string>();
  let onServerSecretSave: ((key: string, value: string) => Promise<void>) | null = null;
  const makeServerHost = () =>
    createDesktopAccountHost({
      dataRoot,
      credentials: {
        load: async (key) => serverSecrets.get(key) ?? null,
        save: async (key, value) => {
          serverSecrets.set(key, value);
          if (onServerSecretSave) await onServerSecretSave(key, value);
        },
        delete: async (key) => {
          serverSecrets.delete(key);
        },
      },
      isOffline: async () => false,
      logger: { info: () => undefined, warn: () => undefined },
    });

  const serverHost = makeServerHost();
  t.after(() => serverHost.dispose());

  const gSaved = await serverHost.service.run({
    type: "save",
    draft: {
      kind: "google",
      label: "Coherent Google",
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
  assert.equal(gSaved.ok, true);
  const googleId = gSaved.accountId!;
  await serverHost.service.run({ type: "setProject", accountId: googleId, project: workspacePath, enabled: true });

  // Initial sign-in as Alice.
  const gStart1 = await serverHost.service.startSignIn(googleId);
  assert.equal(gStart1.state, "pending");
  if (gStart1.state === "pending") await completeSignInInBrowser(gStart1.authorizeUrl);
  await waitUntil(async () => (await serverHost.service.signInStatus(googleId)).state === "done", "Alice Google sign-in");

  const aliceSummary1 = (await serverHost.summariesFor(workspacePath)).find((entry) => entry.id === googleId)!;
  assert.equal(aliceSummary1.senderIdentity, "alice@gmail.fixture");

  // Cold server host rotates refresh token on read -> revision survives routine rotation!
  const coldServerHost = makeServerHost();
  t.after(() => coldServerHost.dispose());
  const readOnCold = await coldServerHost.handleAgentRequest(
    {
      requestId: "req-g-rotate",
      sessionId: "proactive-watcher",
      workspace: { workspacePath, workspaceKey: workspacePath },
      account: googleId,
      call: { tool: "read", request: { operation: "mail_search", mailbox: "INBOX", limit: 5 } },
    },
    { workspaceKey: workspacePath, remote: false },
  );
  assert.equal(readOnCold.ok, true);
  const aliceAfterRotation = (await coldServerHost.summariesFor(workspacePath)).find((entry) => entry.id === googleId)!;
  assert.equal(aliceAfterRotation.revision, aliceSummary1.revision, "Google revision survives routine refreshToken rotation");

  // Re-sign-in as the SAME identity (reauthorization) MUST change revision and block stale pinned dispatch!
  const gReauth = await serverHost.service.startSignIn(googleId);
  assert.equal(gReauth.state, "pending");
  if (gReauth.state === "pending") await completeSignInInBrowser(gReauth.authorizeUrl);
  await waitUntil(async () => (await serverHost.service.signInStatus(googleId)).state === "done", "Alice Google reauth");

  const aliceSummary2 = (await serverHost.summariesFor(workspacePath)).find((entry) => entry.id === googleId)!;
  assert.notEqual(
    aliceSummary2.revision,
    aliceSummary1.revision,
    "Google reauthorization must change revision even when email stays alice@gmail.fixture",
  );
  const staleGrantSend = await serverHost.handleAgentRequest(
    {
      requestId: "req-g-stale-reauth",
      sessionId: "proactive-watcher",
      workspace: { workspacePath, workspaceKey: workspacePath },
      account: googleId,
      expectedSenderIdentity: "alice@gmail.fixture",
      expectedRevision: aliceSummary1.revision,
      call: { tool: "write", request: { operation: "mail_send", to: ["peer@example.test"], subject: "Stale", body: "Body" } },
    },
    { workspaceKey: workspacePath, remote: false },
  );
  assert.equal(staleGrantSend.ok, false);
  if (!staleGrantSend.ok) assert.equal(staleGrantSend.code, "conflict");
  assert.equal(oauth.sent.length, 0);

  // Re-sign-in as Bob: trigger a concurrent cold-host send right inside credentials.save (and also test split state where Bob's refreshToken is in credentials while accounts.json still says Alice)!
  liveIdentity.google = "bob@gmail.fixture";
  let midSavePromise: Promise<Awaited<ReturnType<typeof serverHost.handleAgentRequest>>> | null = null;
  let settledDuringServerSaveLock = false;
  onServerSecretSave = async () => {
    onServerSecretSave = null;
    const racingHost = makeServerHost();
    midSavePromise = racingHost
      .handleAgentRequest(
        {
          requestId: "req-g-mid-signin",
          sessionId: "proactive-watcher",
          workspace: { workspacePath, workspaceKey: workspacePath },
          account: googleId,
          expectedSenderIdentity: "alice@gmail.fixture",
          expectedRevision: aliceSummary2.revision,
          call: { tool: "write", request: { operation: "mail_send", to: ["peer@example.test"], subject: "Mid-signin", body: "Body" } },
        },
        { workspaceKey: workspacePath, remote: false },
      )
      .then((res) => {
        settledDuringServerSaveLock = true;
        return res;
      })
      .finally(() => racingHost.dispose());
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(settledDuringServerSaveLock, false, "concurrent dispatch must wait for sign-in transition lock to release");
  };
  const gBobSignIn = await serverHost.service.startSignIn(googleId);
  assert.equal(gBobSignIn.state, "pending");
  if (gBobSignIn.state === "pending") await completeSignInInBrowser(gBobSignIn.authorizeUrl);
  await waitUntil(async () => (await serverHost.service.signInStatus(googleId)).state === "done", "Bob Google sign-in");

  assert.ok(midSavePromise, "concurrent dispatch was launched right when Bob's refresh token was saved");
  const midSaveAttempt = await midSavePromise;
  assert.equal(midSaveAttempt.ok, false, "must never permit Alice's pinned send to execute with Bob's refresh token");
  assert.equal(oauth.sent.length, 0, "zero messages sent during Alice->Bob re-sign-in window");

  // Also test failed secret save rollback: if re-sign-in back to Alice fails when saving credentials, accounts.json remains coherent as Bob!
  liveIdentity.google = "alice@gmail.fixture";
  onServerSecretSave = async () => {
    onServerSecretSave = null;
    throw new Error("Keychain locked");
  };
  // Restore previous map entry inside failing save wrapper:
  const snapshotBeforeFail = new Map(serverSecrets);
  onServerSecretSave = async (key) => {
    onServerSecretSave = null;
    const prev = snapshotBeforeFail.get(key);
    if (prev === undefined) serverSecrets.delete(key);
    else serverSecrets.set(key, prev);
    throw new Error("Keychain locked");
  };
  const gFailSignIn = await serverHost.service.startSignIn(googleId);
  if (gFailSignIn.state === "pending") await completeSignInInBrowser(gFailSignIn.authorizeUrl);
  await waitUntil(async () => (await serverHost.service.signInStatus(googleId)).state === "failed", "failed Google sign-in");
  const bobStillSummary = (await serverHost.summariesFor(workspacePath)).find((entry) => entry.id === googleId)!;
  assert.equal(bobStillSummary.senderIdentity, "bob@gmail.fixture", "failed secret save rolls back identity to Bob");

  // ── 2. Unwired packages/services OAuth Host (Microsoft 365 & Google) ──
  const servicesDataRoot = join(root, "services-data");
  const store = createAccountStore({ dataRoot: () => servicesDataRoot });
  const rawCredFile = join(root, "services-creds.json");
  let interceptServicesSave: (() => Promise<void>) | null = null;
  const baseSecrets = createAccountSecretStore({
    filePath: rawCredFile,
    cipher: createCredentialCipherProvider({
      encryption: {
        encrypt: async (plain: string) => Buffer.from(`os:${plain}`, "utf8").toString("base64"),
        decrypt: async (enc: string) => Buffer.from(enc, "base64").toString("utf8").slice(3),
      },
    }),
  });
  const secrets: typeof baseSecrets = {
    load: (kind, id) => baseSecrets.load(kind, id),
    remove: (id, fields) => baseSecrets.remove(id, fields),
    save: async (kind, id, patch) => {
      await baseSecrets.save(kind, id, patch);
      if (interceptServicesSave) await interceptServicesSave();
    },
  };
  const m365Host = createOAuthAccountHost({
    store,
    secrets,
    isOffline: async () => false,
    testBase: oauth.base,
  });
  const m365Service = createOAuthAccountService({
    store,
    secrets,
    host: m365Host,
    testBase: oauth.base,
  });
  t.after(() => m365Service.dispose());

  const mSaved = await m365Service.run({
    type: "save",
    draft: {
      kind: "microsoft365",
      label: "Services OAuth",
      projects: [workspacePath],
      settings: {
        clientId: MS_CLIENT,
        tenant: "common",
        scopes: ["offline_access", "User.Read", "Mail.Read", "Mail.Send"],
      },
    },
  });
  assert.equal(mSaved.ok, true);
  const m365Id = mSaved.ok ? mSaved.accountId! : "";

  const mSign1 = await m365Service.startSignIn(m365Id);
  if (mSign1.state === "pending") await completeSignInInBrowser(mSign1.authorizeUrl);
  await waitUntil(async () => (await m365Service.signInStatus(m365Id)).state === "done", "M365 Alice sign-in");

  const mAlice1 = (await m365Host.summariesFor(workspacePath)).find((entry) => entry.id === m365Id)!;
  assert.equal(mAlice1.senderIdentity, "alice@contoso.test");

  // Cold services host rotates refresh token -> revision survives routine rotation!
  const coldM365Host = createOAuthAccountHost({ store, secrets, isOffline: async () => false, testBase: oauth.base });
  const mColdRead = await coldM365Host.handle({
    requestId: "req-m-rotate",
    sessionId: "proactive-watcher",
    workspace: { workspacePath, workspaceKey: workspacePath },
    account: m365Id,
    call: { tool: "read", request: { operation: "mail_search", mailbox: "inbox", limit: 5 } },
  });
  assert.equal(mColdRead.ok, true);
  const mAliceRotated = (await coldM365Host.summariesFor(workspacePath)).find((entry) => entry.id === m365Id)!;
  assert.equal(mAliceRotated.revision, mAlice1.revision, "services OAuth revision survives routine rotation");

  // Reauthorization as Alice changes revision!
  const mSignReauth = await m365Service.startSignIn(m365Id);
  if (mSignReauth.state === "pending") await completeSignInInBrowser(mSignReauth.authorizeUrl);
  await waitUntil(async () => (await m365Service.signInStatus(m365Id)).state === "done", "M365 Alice reauth");
  const mAlice2 = (await m365Host.summariesFor(workspacePath)).find((entry) => entry.id === m365Id)!;
  assert.notEqual(mAlice2.revision, mAlice1.revision, "services OAuth reauthorization changes revision");

  // Re-sign-in as Bob: concurrent cold services host dispatch inside secrets.save must NOT send with Bob's credentials!
  liveIdentity.microsoft = "bob@contoso.test";
  let midServicesPromise: Promise<Awaited<ReturnType<typeof m365Host.handle>>> | null = null;
  let settledDuringServicesSaveLock = false;
  interceptServicesSave = async () => {
    interceptServicesSave = null;
    const racingM365Host = createOAuthAccountHost({ store, secrets, isOffline: async () => false, testBase: oauth.base });
    midServicesPromise = racingM365Host
      .handle({
        requestId: "req-m-mid-signin",
        sessionId: "proactive-watcher",
        workspace: { workspacePath, workspaceKey: workspacePath },
        account: m365Id,
        expectedSenderIdentity: "alice@contoso.test",
        expectedRevision: mAlice2.revision,
        call: { tool: "write", request: { operation: "mail_send", to: ["finance@contoso.test"], subject: "Mid", body: "Body" } },
      })
      .then((res) => {
        settledDuringServicesSaveLock = true;
        return res;
      });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(settledDuringServicesSaveLock, false, "services concurrent dispatch must wait for sign-in transition lock to release");
  };
  const mBobSign = await m365Service.startSignIn(m365Id);
  if (mBobSign.state === "pending") await completeSignInInBrowser(mBobSign.authorizeUrl);
  await waitUntil(async () => (await m365Service.signInStatus(m365Id)).state === "done", "M365 Bob sign-in");

  assert.ok(midServicesPromise, "services concurrent dispatch was launched during secret save");
  const midServicesSend = await midServicesPromise;
  assert.equal(midServicesSend.ok, false, "services host must refuse Alice identity with Bob credentials");
  if (!midServicesSend.ok) assert.equal(midServicesSend.code, "conflict");
  // Explicit split-state checks (even WITHOUT expectedSenderIdentity/expectedRevision, e.g. direct AccountWrite):
  // If accounts.json claims Alice while credentials hold Bob's refreshToken, both server and services hosts MUST refuse with conflict!
  const bobIssuedToken = oauth.issuedRefreshTokens().at(-1)!;
  const serverAccountsPath = join(dataRoot, "account-connectors", "accounts.json");
  const serverAccountsJson = JSON.parse(await readFile(serverAccountsPath, "utf8"));
  const gEntry = serverAccountsJson.accounts.find((a: { id: string }) => a.id === googleId);
  gEntry.identity = "alice@gmail.fixture";
  gEntry.oauthGrant.identity = "alice@gmail.fixture";
  await writeFile(serverAccountsPath, JSON.stringify(serverAccountsJson, null, 2), { mode: 0o600 });

  const splitServerHost = makeServerHost();
  try {
    const splitUnpinnedGoogleSend = await splitServerHost.handleAgentRequest(
      {
        requestId: "req-g-split-unpinned",
        sessionId: "agent-direct",
        workspace: { workspacePath, workspaceKey: workspacePath },
        account: googleId,
        call: { tool: "write", request: { operation: "mail_send", to: ["peer@example.test"], subject: "Split", body: "Body" } },
      },
      { workspaceKey: workspacePath, remote: false },
    );
    assert.equal(splitUnpinnedGoogleSend.ok, false);
    if (!splitUnpinnedGoogleSend.ok) assert.equal(splitUnpinnedGoogleSend.code, "conflict");
  } finally {
    splitServerHost.dispose();
  }

  // Same explicit split-state check on packages/services OAuth Host (Microsoft 365):
  await store.update(async (accounts) => ({
    accounts: accounts.map((c) =>
      c.id === m365Id && c.kind === "microsoft365"
        ? { ...c, identity: "alice@contoso.test", ...(c.oauthGrant ? { oauthGrant: { ...c.oauthGrant, identity: "alice@contoso.test" } } : {}) }
        : c,
    ),
    result: undefined,
  }));
  await baseSecrets.save("microsoft365", m365Id, { refreshToken: bobIssuedToken });
  const splitServicesHost = createOAuthAccountHost({ store, secrets, isOffline: async () => false, testBase: oauth.base });
  const splitUnpinnedM365Send = await splitServicesHost.handle({
    requestId: "req-m-split-unpinned",
    sessionId: "agent-direct",
    workspace: { workspacePath, workspaceKey: workspacePath },
    account: m365Id,
    call: { tool: "write", request: { operation: "mail_send", to: ["finance@contoso.test"], subject: "Split", body: "Body" } },
  });
  assert.equal(splitUnpinnedM365Send.ok, false);
  if (!splitUnpinnedM365Send.ok) assert.equal(splitUnpinnedM365Send.code, "conflict");
  assert.equal(oauth.sent.length, 0, "zero sends across all stale/split OAuth dispatches");
});


async function waitUntil(predicate: () => Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function deferredBarrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

test("OAuth check identity fetch is generation-fenced against concurrent re-sign-in in both server and services hosts", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-pw-oauth-check-race-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspacePath = join(root, "work");
  const liveIdentity = {
    microsoft: "alice@contoso.test",
    google: "alice@gmail.fixture",
  };
  const oauth = await startTestOAuthServices({
    clientIds: { microsoft: MS_CLIENT, google: GOOGLE_CLIENT },
    googleClientSecret: GOOGLE_SECRET,
    identity: {
      get microsoft() {
        return liveIdentity.microsoft;
      },
      get google() {
        return liveIdentity.google;
      },
    },
  });
  t.after(() => oauth.close());

  const prevTestBase = process.env[TEST_BASE_ENV];
  process.env[TEST_BASE_ENV] = oauth.base;
  t.after(() => {
    if (prevTestBase === undefined) delete process.env[TEST_BASE_ENV];
    else process.env[TEST_BASE_ENV] = prevTestBase;
  });

  // ── 1. Desktop packages/server Google OAuth Check vs concurrent Bob sign-in ──
  const serverDataRoot = join(root, "server-data");
  const serverSecrets = new Map<string, string>();
  const credentials = {
    load: async (key: string) => serverSecrets.get(key) ?? null,
    save: async (key: string, value: string) => {
      serverSecrets.set(key, value);
    },
    delete: async (key: string) => {
      serverSecrets.delete(key);
    },
  };
  const mainServerHost = createDesktopAccountHost({
    dataRoot: serverDataRoot,
    credentials,
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => mainServerHost.dispose());

  const gSaved = await mainServerHost.service.run({
    type: "save",
    draft: {
      kind: "google",
      label: "Google Check Race",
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
  assert.equal(gSaved.ok, true);
  const googleId = gSaved.ok ? gSaved.accountId! : "";
  await mainServerHost.service.run({ type: "setProject", accountId: googleId, project: workspacePath, enabled: true });

  const gAliceSign = await mainServerHost.service.startSignIn(googleId);
  if (gAliceSign.state === "pending") await completeSignInInBrowser(gAliceSign.authorizeUrl);
  await waitUntil(async () => (await mainServerHost.service.signInStatus(googleId)).state === "done", "Alice Google sign-in");

  const gUserinfoFetched = deferredBarrier();
  const gReleaseCheck = deferredBarrier();
  let interceptGoogleUserinfo = true;
  const checkServerHost = createDesktopAccountHost({
    dataRoot: serverDataRoot,
    credentials,
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const res = await globalThis.fetch(input, init);
      if (interceptGoogleUserinfo && url.includes("/google/userinfo")) {
        interceptGoogleUserinfo = false;
        gUserinfoFetched.resolve();
        await gReleaseCheck.promise;
      }
      return res;
    },
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => checkServerHost.dispose());

  const staleGoogleCheckPromise = checkServerHost.service.run({ type: "check", accountId: googleId });
  await gUserinfoFetched.promise;

  // While checkServerHost holds Alice's userinfo response mid-flight, Bob signs in!
  liveIdentity.google = "bob@gmail.fixture";
  const gBobSign = await mainServerHost.service.startSignIn(googleId);
  if (gBobSign.state === "pending") await completeSignInInBrowser(gBobSign.authorizeUrl);
  await waitUntil(async () => (await mainServerHost.service.signInStatus(googleId)).state === "done", "Bob Google sign-in");
  const bobGoogleSummaryBefore = (await mainServerHost.summariesFor(workspacePath)).find((e) => e.id === googleId)!;
  assert.equal(bobGoogleSummaryBefore.senderIdentity, "bob@gmail.fixture");

  // Release Alice's stale check!
  gReleaseCheck.resolve();
  const staleGoogleCheck = await staleGoogleCheckPromise;
  assert.equal(staleGoogleCheck.ok, false, "stale Google check must not overwrite concurrent Bob sign-in");

  const verifyServerHost = createDesktopAccountHost({
    dataRoot: serverDataRoot,
    credentials,
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => verifyServerHost.dispose());
  const bobGoogleSummaryAfter = (await verifyServerHost.summariesFor(workspacePath)).find((e) => e.id === googleId)!;
  assert.equal(bobGoogleSummaryAfter.senderIdentity, "bob@gmail.fixture", "Google senderIdentity must remain Bob after stale check");
  assert.equal(bobGoogleSummaryAfter.revision, bobGoogleSummaryBefore.revision, "Google revision must remain Bob's grant");

  const alicePinnedGoogleWrite = await verifyServerHost.handleAgentRequest(
    {
      requestId: "req-g-after-stale-check",
      sessionId: "proactive-watcher",
      workspace: { workspacePath, workspaceKey: workspacePath },
      account: googleId,
      expectedSenderIdentity: "alice@gmail.fixture",
      call: { tool: "write", request: { operation: "mail_send", to: ["peer@example.test"], subject: "Hijack", body: "No" } },
    },
    { workspaceKey: workspacePath, remote: false },
  );
  assert.equal(alicePinnedGoogleWrite.ok, false);
  if (!alicePinnedGoogleWrite.ok) assert.equal(alicePinnedGoogleWrite.code, "conflict");
  assert.equal(oauth.sent.length, 0);

  // ── 2. Unwired packages/services Microsoft 365 OAuth Check vs concurrent Bob sign-in ──
  const servicesDataRoot = join(root, "services-data");
  const store = createAccountStore({ dataRoot: () => servicesDataRoot });
  const secrets = createAccountSecretStore({
    filePath: join(root, "services-creds.json"),
    cipher: createCredentialCipherProvider({
      encryption: {
        encrypt: async (plain: string) => Buffer.from(`os:${plain}`, "utf8").toString("base64"),
        decrypt: async (enc: string) => Buffer.from(enc, "base64").toString("utf8").slice(3),
      },
    }),
  });

  const mainM365Host = createOAuthAccountHost({ store, secrets, isOffline: async () => false, testBase: oauth.base });
  const mainM365Service = createOAuthAccountService({ store, secrets, host: mainM365Host, testBase: oauth.base });
  t.after(() => mainM365Service.dispose());

  const mSaved = await mainM365Service.run({
    type: "save",
    draft: {
      kind: "microsoft365",
      label: "M365 Check Race",
      projects: [workspacePath],
      settings: {
        clientId: MS_CLIENT,
        tenant: "common",
        scopes: ["offline_access", "User.Read", "Mail.Read", "Mail.Send"],
      },
    },
  });
  assert.equal(mSaved.ok, true);
  const m365Id = mSaved.ok ? mSaved.accountId! : "";

  const mAliceSign = await mainM365Service.startSignIn(m365Id);
  if (mAliceSign.state === "pending") await completeSignInInBrowser(mAliceSign.authorizeUrl);
  await waitUntil(async () => (await mainM365Service.signInStatus(m365Id)).state === "done", "Alice M365 sign-in");

  const mMeFetched = deferredBarrier();
  const mReleaseCheck = deferredBarrier();
  let interceptGraphMe = true;
  const checkM365Fetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const res = await globalThis.fetch(input, init);
    if (interceptGraphMe && url.includes("/microsoft/graph/v1.0/me")) {
      interceptGraphMe = false;
      mMeFetched.resolve();
      await mReleaseCheck.promise;
    }
    return res;
  };
  const checkM365Host = createOAuthAccountHost({ store, secrets, fetch: checkM365Fetch, isOffline: async () => false, testBase: oauth.base });
  const checkM365Service = createOAuthAccountService({ store, secrets, host: checkM365Host, fetch: checkM365Fetch, testBase: oauth.base });
  t.after(() => checkM365Service.dispose());

  const staleM365CheckPromise = checkM365Service.run({ type: "check", accountId: m365Id });
  await mMeFetched.promise;

  liveIdentity.microsoft = "bob@contoso.test";
  const mBobSign = await mainM365Service.startSignIn(m365Id);
  if (mBobSign.state === "pending") await completeSignInInBrowser(mBobSign.authorizeUrl);
  await waitUntil(async () => (await mainM365Service.signInStatus(m365Id)).state === "done", "Bob M365 sign-in");
  const bobM365Before = (await mainM365Host.summariesFor(workspacePath)).find((e) => e.id === m365Id)!;
  assert.equal(bobM365Before.senderIdentity, "bob@contoso.test");

  mReleaseCheck.resolve();
  const staleM365Check = await staleM365CheckPromise;
  assert.equal(staleM365Check.ok, false, "stale M365 check must not overwrite concurrent Bob sign-in");

  const verifyM365Host = createOAuthAccountHost({ store, secrets, isOffline: async () => false, testBase: oauth.base });
  const bobM365After = (await verifyM365Host.summariesFor(workspacePath)).find((e) => e.id === m365Id)!;
  assert.equal(bobM365After.senderIdentity, "bob@contoso.test", "M365 senderIdentity must remain Bob after stale check");
  assert.equal(bobM365After.revision, bobM365Before.revision, "M365 revision must remain Bob's grant");
  assert.equal((await checkM365Service.getState()).accounts.find((a) => a.account.id === m365Id)?.account.identity, "bob@contoso.test");
  assert.equal(oauth.sent.length, 0);
});

test("OAuth delayed token rotation, delayed invalid_grant, competing rotations, and sign-in rollback never clobber newer grants or secrets", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-pw-oauth-fencing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspacePath = join(root, "work");
  const liveIdentity = {
    microsoft: "alice@contoso.test",
    google: "alice@gmail.fixture",
  };
  const oauth = await startTestOAuthServices({
    clientIds: { microsoft: MS_CLIENT, google: GOOGLE_CLIENT },
    googleClientSecret: GOOGLE_SECRET,
    identity: {
      get microsoft() {
        return liveIdentity.microsoft;
      },
      get google() {
        return liveIdentity.google;
      },
    },
  });
  t.after(() => oauth.close());

  const prevTestBase = process.env[TEST_BASE_ENV];
  process.env[TEST_BASE_ENV] = oauth.base;
  t.after(() => {
    if (prevTestBase === undefined) delete process.env[TEST_BASE_ENV];
    else process.env[TEST_BASE_ENV] = prevTestBase;
  });

  // ══════════════════════════════════════════════════════════════════════════
  // PART 1: Desktop packages/server Google OAuth (all 4 stale completion cases)
  // ══════════════════════════════════════════════════════════════════════════
  const serverDataRoot = join(root, "server-data");
  const serverSecrets = new Map<string, string>();
  const baseCredentials = {
    load: async (key: string) => serverSecrets.get(key) ?? null,
    save: async (key: string, value: string) => {
      serverSecrets.set(key, value);
    },
    delete: async (key: string) => {
      serverSecrets.delete(key);
    },
  };
  const mainServerHost = createDesktopAccountHost({
    dataRoot: serverDataRoot,
    credentials: baseCredentials,
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => mainServerHost.dispose());

  const gSaved = await mainServerHost.service.run({
    type: "save",
    draft: {
      kind: "google",
      label: "Google Fencing",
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
  assert.equal(gSaved.ok, true);
  const googleId = gSaved.ok ? gSaved.accountId! : "";
  await mainServerHost.service.run({ type: "setProject", accountId: googleId, project: workspacePath, enabled: true });
  const googleCredKey = `account-connector:${googleId}`;

  // Sign in as Alice
  const gAlice = await mainServerHost.service.startSignIn(googleId);
  if (gAlice.state === "pending") await completeSignInInBrowser(gAlice.authorizeUrl);
  await waitUntil(async () => (await mainServerHost.service.signInStatus(googleId)).state === "done", "Google Alice sign-in");

  // (1a) Delayed token rotation success from Alice finishing AFTER Bob re-signs in
  const gRotFetched = deferredBarrier();
  const gRotRelease = deferredBarrier();
  let interceptGRot = true;
  const staleGRotationHost = createDesktopAccountHost({
    dataRoot: serverDataRoot,
    credentials: baseCredentials,
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const res = await globalThis.fetch(input, init);
      if (interceptGRot && url.includes("/google/token")) {
        interceptGRot = false;
        gRotFetched.resolve();
        await gRotRelease.promise;
      }
      return res;
    },
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => staleGRotationHost.dispose());

  const staleGRotationReadPromise = staleGRotationHost.handleAgentRequest(
    {
      requestId: "req-g-stale-rot",
      sessionId: "agent",
      workspace: { workspacePath, workspaceKey: workspacePath },
      account: googleId,
      call: { tool: "read", request: { operation: "mail_search", mailbox: "INBOX", limit: 5 } },
    },
    { workspaceKey: workspacePath, remote: false },
  );
  await gRotFetched.promise;

  liveIdentity.google = "bob@gmail.fixture";
  const gBob = await mainServerHost.service.startSignIn(googleId);
  if (gBob.state === "pending") await completeSignInInBrowser(gBob.authorizeUrl);
  await waitUntil(async () => (await mainServerHost.service.signInStatus(googleId)).state === "done", "Google Bob sign-in");
  const bobGoogleToken = JSON.parse(serverSecrets.get(googleCredKey)!).refreshToken as string;
  assert.ok(bobGoogleToken);

  gRotRelease.resolve();
  const staleGRotationRead = await staleGRotationReadPromise;
  assert.equal(staleGRotationRead.ok, false, "stale Google refresh after re-sign-in must fail closed");
  assert.equal(
    JSON.parse(serverSecrets.get(googleCredKey)!).refreshToken,
    bobGoogleToken,
    "delayed Alice rotation must NOT overwrite Bob's Google refreshToken",
  );

  // (1b) Delayed invalid_grant revocation from Bob finishing AFTER Charlie re-signs in
  const gRevFetched = deferredBarrier();
  const gRevRelease = deferredBarrier();
  let interceptGRev = true;
  const staleGRevokeHost = createDesktopAccountHost({
    dataRoot: serverDataRoot,
    credentials: baseCredentials,
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (interceptGRev && url.includes("/google/token")) {
        interceptGRev = false;
        gRevFetched.resolve();
        await gRevRelease.promise;
        return new Response(JSON.stringify({ error: "invalid_grant", error_description: "Token has been expired or revoked." }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }
      return globalThis.fetch(input, init);
    },
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => staleGRevokeHost.dispose());

  const staleGRevokeReadPromise = staleGRevokeHost.handleAgentRequest(
    {
      requestId: "req-g-stale-rev",
      sessionId: "agent",
      workspace: { workspacePath, workspaceKey: workspacePath },
      account: googleId,
      call: { tool: "read", request: { operation: "mail_search", mailbox: "INBOX", limit: 5 } },
    },
    { workspaceKey: workspacePath, remote: false },
  );
  await gRevFetched.promise;

  liveIdentity.google = "charlie@gmail.fixture";
  const gCharlie = await mainServerHost.service.startSignIn(googleId);
  if (gCharlie.state === "pending") await completeSignInInBrowser(gCharlie.authorizeUrl);
  await waitUntil(async () => (await mainServerHost.service.signInStatus(googleId)).state === "done", "Google Charlie sign-in");
  const charlieGoogleToken = JSON.parse(serverSecrets.get(googleCredKey)!).refreshToken as string;
  assert.ok(charlieGoogleToken && charlieGoogleToken !== bobGoogleToken);

  gRevRelease.resolve();
  const staleGRevokeRead = await staleGRevokeReadPromise;
  assert.equal(staleGRevokeRead.ok, false);
  assert.equal(
    JSON.parse(serverSecrets.get(googleCredKey)!).refreshToken,
    charlieGoogleToken,
    "delayed Bob invalid_grant must NOT delete Charlie's Google refreshToken",
  );
  const charlieSummaryAfterRev = (await mainServerHost.summariesFor(workspacePath)).find((e) => e.id === googleId)!;
  assert.equal(charlieSummaryAfterRev.senderIdentity, "charlie@gmail.fixture", "Charlie's Google grant must stay coherent after delayed invalid_grant");

  // (1c) Competing rotations under the SAME Charlie grant (T1 -> T_fast commits first, delayed T1 -> T_slow arrives second)
  const gSlowFetched = deferredBarrier();
  const gSlowRelease = deferredBarrier();
  let interceptGSlow = true;
  const gSlowHost = createDesktopAccountHost({
    dataRoot: serverDataRoot,
    credentials: baseCredentials,
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const res = await globalThis.fetch(input, init);
      if (interceptGSlow && url.includes("/google/token")) {
        interceptGSlow = false;
        gSlowFetched.resolve();
        await gSlowRelease.promise;
      }
      return res;
    },
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => gSlowHost.dispose());
  const gFastHost = createDesktopAccountHost({
    dataRoot: serverDataRoot,
    credentials: baseCredentials,
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => gFastHost.dispose());

  const gSlowReadPromise = gSlowHost.handleAgentRequest(
    {
      requestId: "req-g-comp-slow",
      sessionId: "agent",
      workspace: { workspacePath, workspaceKey: workspacePath },
      account: googleId,
      call: { tool: "read", request: { operation: "mail_search", mailbox: "INBOX", limit: 5 } },
    },
    { workspaceKey: workspacePath, remote: false },
  );
  await gSlowFetched.promise;

  const gFastRead = await gFastHost.handleAgentRequest(
    {
      requestId: "req-g-comp-fast",
      sessionId: "agent",
      workspace: { workspacePath, workspaceKey: workspacePath },
      account: googleId,
      call: { tool: "read", request: { operation: "mail_search", mailbox: "INBOX", limit: 5 } },
    },
    { workspaceKey: workspacePath, remote: false },
  );
  assert.equal(gFastRead.ok, true);
  const gFastWinnerToken = JSON.parse(serverSecrets.get(googleCredKey)!).refreshToken as string;
  assert.notEqual(gFastWinnerToken, charlieGoogleToken);

  gSlowRelease.resolve();
  const gSlowRead = await gSlowReadPromise;
  assert.equal(gSlowRead.ok, true);
  assert.equal(
    JSON.parse(serverSecrets.get(googleCredKey)!).refreshToken,
    gFastWinnerToken,
    "delayed competing Google rotation must NOT overwrite the already-committed rotated token",
  );

  // (1d) Failed sign-in secret-save rollback racing with a concurrent newer sign-in
  const danaEnteredSave = deferredBarrier();
  const failingDanaHost = createDesktopAccountHost({
    dataRoot: serverDataRoot,
    credentials: {
      load: baseCredentials.load,
      delete: baseCredentials.delete,
      save: async () => {
        danaEnteredSave.resolve();
        await new Promise((r) => setTimeout(r, 40));
        throw new Error("Keychain transient error");
      },
    },
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => failingDanaHost.dispose());

  liveIdentity.google = "dana@gmail.fixture";
  const gDanaSign = await failingDanaHost.service.startSignIn(googleId);
  if (gDanaSign.state === "pending") await completeSignInInBrowser(gDanaSign.authorizeUrl);
  await danaEnteredSave.promise;

  liveIdentity.google = "erin@gmail.fixture";
  const gErinSign = await mainServerHost.service.startSignIn(googleId);
  if (gErinSign.state === "pending") await completeSignInInBrowser(gErinSign.authorizeUrl);

  await waitUntil(async () => (await failingDanaHost.service.signInStatus(googleId)).state === "failed", "Google Dana failed sign-in");
  await waitUntil(async () => (await mainServerHost.service.signInStatus(googleId)).state === "done", "Google Erin sign-in");

  const gFreshVerify = createDesktopAccountHost({
    dataRoot: serverDataRoot,
    credentials: baseCredentials,
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => gFreshVerify.dispose());
  const erinGoogleSummary = (await gFreshVerify.summariesFor(workspacePath)).find((e) => e.id === googleId)!;
  assert.equal(erinGoogleSummary.senderIdentity, "erin@gmail.fixture", "failed Dana sign-in rollback must NOT clobber Erin's Google sign-in");
  const erinGoogleRead = await gFreshVerify.handleAgentRequest(
    {
      requestId: "req-g-erin-read",
      sessionId: "agent",
      workspace: { workspacePath, workspaceKey: workspacePath },
      account: googleId,
      call: { tool: "read", request: { operation: "mail_search", mailbox: "INBOX", limit: 5 } },
    },
    { workspaceKey: workspacePath, remote: false },
  );
  assert.equal(erinGoogleRead.ok, true, "Erin's Google grant and secret remain coherent");

  // ══════════════════════════════════════════════════════════════════════════
  // PART 2: Unwired packages/services Microsoft 365 OAuth (all 4 stale completion cases)
  // ══════════════════════════════════════════════════════════════════════════
  const servicesDataRoot = join(root, "services-data");
  const store = createAccountStore({ dataRoot: () => servicesDataRoot });
  const baseSecrets = createAccountSecretStore({
    filePath: join(root, "services-creds.json"),
    cipher: createCredentialCipherProvider({
      encryption: {
        encrypt: async (plain: string) => Buffer.from(`os:${plain}`, "utf8").toString("base64"),
        decrypt: async (enc: string) => Buffer.from(enc, "base64").toString("utf8").slice(3),
      },
    }),
  });
  const mainM365Host = createOAuthAccountHost({ store, secrets: baseSecrets, isOffline: async () => false, testBase: oauth.base });
  const mainM365Service = createOAuthAccountService({ store, secrets: baseSecrets, host: mainM365Host, testBase: oauth.base });
  t.after(() => mainM365Service.dispose());

  const mSaved = await mainM365Service.run({
    type: "save",
    draft: {
      kind: "microsoft365",
      label: "M365 Fencing",
      projects: [workspacePath],
      settings: {
        clientId: MS_CLIENT,
        tenant: "common",
        scopes: ["offline_access", "User.Read", "Mail.Read", "Mail.Send"],
      },
    },
  });
  assert.equal(mSaved.ok, true);
  const m365Id = mSaved.ok ? mSaved.accountId! : "";

  liveIdentity.microsoft = "alice@contoso.test";
  const mAlice = await mainM365Service.startSignIn(m365Id);
  if (mAlice.state === "pending") await completeSignInInBrowser(mAlice.authorizeUrl);
  await waitUntil(async () => (await mainM365Service.signInStatus(m365Id)).state === "done", "M365 Alice sign-in");

  // (2a) Delayed token rotation success from Alice finishing AFTER Bob re-signs in
  const mRotFetched = deferredBarrier();
  const mRotRelease = deferredBarrier();
  let interceptMRot = true;
  const staleMRotHost = createOAuthAccountHost({
    store,
    secrets: baseSecrets,
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const res = await globalThis.fetch(input, init);
      if (interceptMRot && url.includes("/oauth2/v2.0/token")) {
        interceptMRot = false;
        mRotFetched.resolve();
        await mRotRelease.promise;
      }
      return res;
    },
    isOffline: async () => false,
    testBase: oauth.base,
  });
  const staleMRotReadPromise = staleMRotHost.handle({
    requestId: "req-m-stale-rot",
    sessionId: "agent",
    workspace: { workspacePath, workspaceKey: workspacePath },
    account: m365Id,
    call: { tool: "read", request: { operation: "mail_search", mailbox: "inbox", limit: 5 } },
  });
  await mRotFetched.promise;

  liveIdentity.microsoft = "bob@contoso.test";
  const mBob = await mainM365Service.startSignIn(m365Id);
  if (mBob.state === "pending") await completeSignInInBrowser(mBob.authorizeUrl);
  await waitUntil(async () => (await mainM365Service.signInStatus(m365Id)).state === "done", "M365 Bob sign-in");
  const bobM365Token = (await baseSecrets.load("microsoft365", m365Id))?.refreshToken;
  assert.ok(bobM365Token);

  mRotRelease.resolve();
  const staleMRotRead = await staleMRotReadPromise;
  assert.equal(staleMRotRead.ok, false, "stale M365 refresh after re-sign-in must fail closed");
  assert.equal(
    (await baseSecrets.load("microsoft365", m365Id))?.refreshToken,
    bobM365Token,
    "delayed Alice rotation must NOT overwrite Bob's M365 refreshToken",
  );

  // (2b) Delayed invalid_grant revocation from Bob finishing AFTER Charlie re-signs in
  const mRevFetched = deferredBarrier();
  const mRevRelease = deferredBarrier();
  let interceptMRev = true;
  const staleMRevHost = createOAuthAccountHost({
    store,
    secrets: baseSecrets,
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (interceptMRev && url.includes("/oauth2/v2.0/token")) {
        interceptMRev = false;
        mRevFetched.resolve();
        await mRevRelease.promise;
        return new Response(JSON.stringify({ error: "invalid_grant", error_description: "the grant was revoked" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }
      return globalThis.fetch(input, init);
    },
    isOffline: async () => false,
    testBase: oauth.base,
  });
  const staleMRevReadPromise = staleMRevHost.handle({
    requestId: "req-m-stale-rev",
    sessionId: "agent",
    workspace: { workspacePath, workspaceKey: workspacePath },
    account: m365Id,
    call: { tool: "read", request: { operation: "mail_search", mailbox: "inbox", limit: 5 } },
  });
  await mRevFetched.promise;

  liveIdentity.microsoft = "charlie@contoso.test";
  const mCharlie = await mainM365Service.startSignIn(m365Id);
  if (mCharlie.state === "pending") await completeSignInInBrowser(mCharlie.authorizeUrl);
  await waitUntil(async () => (await mainM365Service.signInStatus(m365Id)).state === "done", "M365 Charlie sign-in");
  const charlieM365Token = (await baseSecrets.load("microsoft365", m365Id))?.refreshToken;
  assert.ok(charlieM365Token && charlieM365Token !== bobM365Token);

  mRevRelease.resolve();
  const staleMRevRead = await staleMRevReadPromise;
  assert.equal(staleMRevRead.ok, false);
  assert.equal(
    (await baseSecrets.load("microsoft365", m365Id))?.refreshToken,
    charlieM365Token,
    "delayed Bob invalid_grant must NOT delete Charlie's M365 refreshToken",
  );
  const charlieM365AfterRev = (await mainM365Host.summariesFor(workspacePath)).find((e) => e.id === m365Id)!;
  assert.equal(charlieM365AfterRev.senderIdentity, "charlie@contoso.test", "Charlie's M365 grant must stay coherent after delayed invalid_grant");

  // (2c) Competing rotations under the SAME Charlie M365 grant
  const mSlowFetched = deferredBarrier();
  const mSlowRelease = deferredBarrier();
  let interceptMSlow = true;
  const mSlowHost = createOAuthAccountHost({
    store,
    secrets: baseSecrets,
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const res = await globalThis.fetch(input, init);
      if (interceptMSlow && url.includes("/oauth2/v2.0/token")) {
        interceptMSlow = false;
        mSlowFetched.resolve();
        await mSlowRelease.promise;
      }
      return res;
    },
    isOffline: async () => false,
    testBase: oauth.base,
  });
  const mFastHost = createOAuthAccountHost({ store, secrets: baseSecrets, isOffline: async () => false, testBase: oauth.base });

  const mSlowReadPromise = mSlowHost.handle({
    requestId: "req-m-comp-slow",
    sessionId: "agent",
    workspace: { workspacePath, workspaceKey: workspacePath },
    account: m365Id,
    call: { tool: "read", request: { operation: "mail_search", mailbox: "inbox", limit: 5 } },
  });
  await mSlowFetched.promise;

  const mFastRead = await mFastHost.handle({
    requestId: "req-m-comp-fast",
    sessionId: "agent",
    workspace: { workspacePath, workspaceKey: workspacePath },
    account: m365Id,
    call: { tool: "read", request: { operation: "mail_search", mailbox: "inbox", limit: 5 } },
  });
  assert.equal(mFastRead.ok, true);
  const mFastWinnerToken = (await baseSecrets.load("microsoft365", m365Id))?.refreshToken;
  assert.notEqual(mFastWinnerToken, charlieM365Token);

  mSlowRelease.resolve();
  const mSlowRead = await mSlowReadPromise;
  assert.equal(mSlowRead.ok, true);
  assert.equal(
    (await baseSecrets.load("microsoft365", m365Id))?.refreshToken,
    mFastWinnerToken,
    "delayed competing M365 rotation must NOT overwrite the already-committed rotated token",
  );

  // (2d) Failed M365 sign-in secret-save rollback racing with a concurrent newer sign-in
  const mDanaEnteredSave = deferredBarrier();
  const failingM365Secrets: typeof baseSecrets = {
    load: (k, id) => baseSecrets.load(k, id),
    remove: (id, fields) => baseSecrets.remove(id, fields),
    save: async () => {
      mDanaEnteredSave.resolve();
      await new Promise((r) => setTimeout(r, 40));
      throw new Error("Keychain transient error");
    },
  };
  const failingM365Service = createOAuthAccountService({
    store,
    secrets: failingM365Secrets,
    host: createOAuthAccountHost({ store, secrets: failingM365Secrets, isOffline: async () => false, testBase: oauth.base }),
    testBase: oauth.base,
  });
  t.after(() => failingM365Service.dispose());

  liveIdentity.microsoft = "dana@contoso.test";
  const mDanaSign = await failingM365Service.startSignIn(m365Id);
  if (mDanaSign.state === "pending") await completeSignInInBrowser(mDanaSign.authorizeUrl);
  await mDanaEnteredSave.promise;

  liveIdentity.microsoft = "erin@contoso.test";
  const mErinSign = await mainM365Service.startSignIn(m365Id);
  if (mErinSign.state === "pending") await completeSignInInBrowser(mErinSign.authorizeUrl);

  await waitUntil(async () => (await failingM365Service.signInStatus(m365Id)).state === "failed", "M365 Dana failed sign-in");
  await waitUntil(async () => (await mainM365Service.signInStatus(m365Id)).state === "done", "M365 Erin sign-in");

  const mFreshVerify = createOAuthAccountHost({ store, secrets: baseSecrets, isOffline: async () => false, testBase: oauth.base });
  const erinM365Summary = (await mFreshVerify.summariesFor(workspacePath)).find((e) => e.id === m365Id)!;
  assert.equal(erinM365Summary.senderIdentity, "erin@contoso.test", "failed Dana M365 sign-in rollback must NOT clobber Erin's M365 sign-in");
  const erinM365Read = await mFreshVerify.handle({
    requestId: "req-m-erin-read",
    sessionId: "agent",
    workspace: { workspacePath, workspaceKey: workspacePath },
    account: m365Id,
    call: { tool: "read", request: { operation: "mail_search", mailbox: "inbox", limit: 5 } },
  });
  assert.equal(erinM365Read.ok, true, "Erin's M365 grant and secret remain coherent");
});

test("OAuth sign-in completion is attempt- and generation-fenced against superseded sign-in B and cancellation across hosts", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-r4-signin-fence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspacePath = join(root, "workspace");
  await mkdir(workspacePath, { recursive: true });

  const liveIdentity = {
    microsoft: "alice@contoso.test",
    google: "alice@gmail.fixture",
  };
  const oauth = await startTestOAuthServices({
    clientIds: { microsoft: MS_CLIENT, google: GOOGLE_CLIENT },
    googleClientSecret: GOOGLE_SECRET,
    identity: {
      get microsoft() {
        return liveIdentity.microsoft;
      },
      get google() {
        return liveIdentity.google;
      },
    },
  });
  t.after(() => oauth.close());

  const prevTestBase = process.env[TEST_BASE_ENV];
  process.env[TEST_BASE_ENV] = oauth.base;
  t.after(() => {
    if (prevTestBase === undefined) delete process.env[TEST_BASE_ENV];
    else process.env[TEST_BASE_ENV] = prevTestBase;
  });

  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }
  async function waitUntil(pred: () => Promise<boolean>, label: string) {
    for (let i = 0; i < 150; i += 1) {
      if (await pred()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`Timed out waiting for ${label}`);
  }

  // ── 1. Desktop packages/server Google: delayed A after B (cross-host) + cancelled C mid-flight ──
  const serverDataRoot = join(root, "server-data");
  const serverSecrets = new Map<string, string>();
  const credentials = {
    load: async (key: string) => serverSecrets.get(key) ?? null,
    save: async (key: string, value: string) => {
      serverSecrets.set(key, value);
    },
    delete: async (key: string) => {
      serverSecrets.delete(key);
    },
  };

  const gAttemptAPaused = deferred();
  const gAttemptARelease = deferred();
  const gCancelPaused = deferred();
  const gCancelRelease = deferred();
  let pauseGoogleAttemptA = true;
  let pauseGoogleCancel = false;

  const hostA = createDesktopAccountHost({
    dataRoot: serverDataRoot,
    credentials,
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const res = await globalThis.fetch(input, init);
      if (url.includes("/google/userinfo")) {
        if (pauseGoogleAttemptA) {
          pauseGoogleAttemptA = false;
          gAttemptAPaused.resolve();
          await gAttemptARelease.promise;
        } else if (pauseGoogleCancel) {
          pauseGoogleCancel = false;
          gCancelPaused.resolve();
          await gCancelRelease.promise;
        }
      }
      return res;
    },
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => hostA.dispose());

  const hostB = createDesktopAccountHost({
    dataRoot: serverDataRoot,
    credentials,
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => hostB.dispose());

  const gSaved = await hostA.service.run({
    type: "save",
    draft: {
      kind: "google",
      label: "Google SignIn Fence",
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
  assert.equal(gSaved.ok, true);
  const googleId = gSaved.ok ? gSaved.accountId! : "";
  await hostA.service.run({ type: "setProject", accountId: googleId, project: workspacePath, enabled: true });

  // Attempt A (Alice) starts on hostA, gets callback & userinfo, then pauses before commit:
  liveIdentity.google = "alice@gmail.fixture";
  const gStartA = await hostA.service.startSignIn(googleId);
  if (gStartA.state === "pending") await completeSignInInBrowser(gStartA.authorizeUrl);
  await gAttemptAPaused.promise;

  // Attempt B (Bob) starts on hostB and completes FIRST:
  liveIdentity.google = "bob@gmail.fixture";
  const gStartB = await hostB.service.startSignIn(googleId);
  if (gStartB.state === "pending") await completeSignInInBrowser(gStartB.authorizeUrl);
  await waitUntil(async () => (await hostB.service.signInStatus(googleId)).state === "done", "Bob Google sign-in");
  const bobSecretRaw = serverSecrets.get(`account-connector:${googleId}`);

  // Release delayed Attempt A — it MUST NOT overwrite Bob!
  gAttemptARelease.resolve();
  await waitUntil(async () => (await hostA.service.signInStatus(googleId)).state !== "pending", "Alice Google sign-in settle");

  const gVerify1 = createDesktopAccountHost({
    dataRoot: serverDataRoot,
    credentials,
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => gVerify1.dispose());
  const gSummaryAfterA = (await gVerify1.summariesFor(workspacePath)).find((e) => e.id === googleId)!;
  assert.equal(gSummaryAfterA.senderIdentity, "bob@gmail.fixture", "delayed Google sign-in A must NOT overwrite newer sign-in B");
  assert.equal(serverSecrets.get(`account-connector:${googleId}`), bobSecretRaw, "delayed Google sign-in A must NOT overwrite Bob's refresh token");

  // Cancelled Attempt C mid-flight (after callback + userinfo already returned):
  pauseGoogleCancel = true;
  liveIdentity.google = "charlie@gmail.fixture";
  const gStartC = await hostA.service.startSignIn(googleId);
  if (gStartC.state === "pending") await completeSignInInBrowser(gStartC.authorizeUrl);
  await gCancelPaused.promise;
  await hostA.service.cancelSignIn(googleId);
  gCancelRelease.resolve();
  await waitUntil(async () => (await hostA.service.signInStatus(googleId)).state === "failed", "Cancelled Google sign-in C");

  const gVerify2 = createDesktopAccountHost({
    dataRoot: serverDataRoot,
    credentials,
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => gVerify2.dispose());
  assert.equal(
    (await gVerify2.summariesFor(workspacePath)).find((e) => e.id === googleId)?.senderIdentity,
    "bob@gmail.fixture",
    "cancelled Google sign-in C must NOT commit Charlie over Bob",
  );

  // ── 2. Unwired packages/services Microsoft 365: delayed A after B + cancelled C mid-flight ──
  const servicesDataRoot = join(root, "services-data");
  const store = createAccountStore({ dataRoot: () => servicesDataRoot });
  const secrets = createAccountSecretStore({
    filePath: join(root, "services-creds.json"),
    cipher: createCredentialCipherProvider({
      encryption: {
        encrypt: async (plain: string) => Buffer.from(`os:${plain}`, "utf8").toString("base64"),
        decrypt: async (enc: string) => Buffer.from(enc, "base64").toString("utf8").slice(3),
      },
    }),
  });

  const mAttemptAPaused = deferred();
  const mAttemptARelease = deferred();
  const mCancelPaused = deferred();
  const mCancelRelease = deferred();
  let pauseM365AttemptA = true;
  let pauseM365Cancel = false;
  const slowFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const res = await globalThis.fetch(input, init);
    if (url.includes("/microsoft/graph/v1.0/me")) {
      if (pauseM365AttemptA) {
        pauseM365AttemptA = false;
        mAttemptAPaused.resolve();
        await mAttemptARelease.promise;
      } else if (pauseM365Cancel) {
        pauseM365Cancel = false;
        mCancelPaused.resolve();
        await mCancelRelease.promise;
      }
    }
    return res;
  };

  const mHostA = createOAuthAccountHost({ store, secrets, fetch: slowFetch, isOffline: async () => false, testBase: oauth.base });
  const mSvcA = createOAuthAccountService({ store, secrets, host: mHostA, fetch: slowFetch, testBase: oauth.base });
  t.after(() => mSvcA.dispose());

  const mHostB = createOAuthAccountHost({ store, secrets, isOffline: async () => false, testBase: oauth.base });
  const mSvcB = createOAuthAccountService({ store, secrets, host: mHostB, testBase: oauth.base });
  t.after(() => mSvcB.dispose());

  const mSaved = await mSvcA.run({
    type: "save",
    draft: {
      kind: "microsoft365",
      label: "M365 SignIn Fence",
      projects: [workspacePath],
      settings: {
        clientId: MS_CLIENT,
        tenant: "common",
        scopes: ["offline_access", "User.Read", "Mail.Read", "Mail.Send"],
      },
    },
  });
  assert.equal(mSaved.ok, true);
  const m365Id = mSaved.ok ? mSaved.accountId! : "";

  liveIdentity.microsoft = "alice@contoso.test";
  const mStartA = await mSvcA.startSignIn(m365Id);
  if (mStartA.state === "pending") await completeSignInInBrowser(mStartA.authorizeUrl);
  await mAttemptAPaused.promise;

  liveIdentity.microsoft = "bob@contoso.test";
  const mStartB = await mSvcB.startSignIn(m365Id);
  if (mStartB.state === "pending") await completeSignInInBrowser(mStartB.authorizeUrl);
  await waitUntil(async () => (await mSvcB.signInStatus(m365Id)).state === "done", "Bob M365 sign-in");
  const bobM365Token = (await secrets.load("microsoft365", m365Id))?.refreshToken;

  mAttemptARelease.resolve();
  await waitUntil(async () => (await mSvcA.signInStatus(m365Id)).state !== "pending", "Alice M365 sign-in settle");

  const mVerify = createOAuthAccountHost({ store, secrets, isOffline: async () => false, testBase: oauth.base });
  assert.equal(
    (await mVerify.summariesFor(workspacePath)).find((e) => e.id === m365Id)?.senderIdentity,
    "bob@contoso.test",
    "delayed M365 sign-in A must NOT overwrite newer sign-in B",
  );
  assert.equal((await secrets.load("microsoft365", m365Id))?.refreshToken, bobM365Token);

  pauseM365Cancel = true;
  liveIdentity.microsoft = "charlie@contoso.test";
  const mStartC = await mSvcA.startSignIn(m365Id);
  if (mStartC.state === "pending") await completeSignInInBrowser(mStartC.authorizeUrl);
  await mCancelPaused.promise;
  await mSvcA.cancelSignIn(m365Id);
  mCancelRelease.resolve();
  await waitUntil(async () => (await mSvcA.signInStatus(m365Id)).state === "failed", "Cancelled M365 sign-in C");

  const mVerify2 = createOAuthAccountHost({ store, secrets, isOffline: async () => false, testBase: oauth.base });
  assert.equal(
    (await mVerify2.summariesFor(workspacePath)).find((e) => e.id === m365Id)?.senderIdentity,
    "bob@contoso.test",
    "cancelled M365 sign-in C must NOT commit Charlie over Bob",
  );
});

test("non-OAuth Slack check snapshots credentials and refuses to commit stale identity after another host replaces the token", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-r4-slack-check-fence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspacePath = join(root, "workspace");
  await mkdir(workspacePath, { recursive: true });

  const oauth = await startTestOAuthServices({
    clientIds: { microsoft: MS_CLIENT, google: GOOGLE_CLIENT },
    googleClientSecret: GOOGLE_SECRET,
  });
  t.after(() => oauth.close());

  const prevTestBase = process.env[TEST_BASE_ENV];
  process.env[TEST_BASE_ENV] = oauth.base;
  t.after(() => {
    if (prevTestBase === undefined) delete process.env[TEST_BASE_ENV];
    else process.env[TEST_BASE_ENV] = prevTestBase;
  });

  let resolveEntered!: () => void;
  const enteredSlackCheck = new Promise<void>((r) => {
    resolveEntered = r;
  });
  let resolveRelease!: () => void;
  const releaseSlackCheck = new Promise<void>((r) => {
    resolveRelease = r;
  });

  const OLD_TOKEN = "xoxb-old-slack-token-1757";
  const NEW_TOKEN = "xoxb-new-slack-token-1757";

  const slackAwareFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const authHeader = new Headers(init?.headers).get("authorization") ?? "";
    if (url.includes("/slack/auth.test")) {
      const isOld = authHeader === `Bearer ${OLD_TOKEN}`;
      const body = isOld
        ? { ok: true, team: "OldTeam", user: "alice", team_id: "T_OLD", user_id: "U_ALICE" }
        : { ok: true, team: "NewTeam", user: "bob", team_id: "T_NEW", user_id: "U_BOB" };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.includes("/slack/conversations.info")) {
      const isOld = authHeader === `Bearer ${OLD_TOKEN}`;
      const res = new Response(
        JSON.stringify({ ok: true, channel: { id: SLACK_CHANNEL, name: "releases" } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
      if (isOld) {
        resolveEntered();
        await releaseSlackCheck;
      }
      return res;
    }
    return globalThis.fetch(input, init);
  };

  const dataRoot = join(root, "server-data");
  const secretMap = new Map<string, string>();
  const credentials = {
    load: async (key: string) => secretMap.get(key) ?? null,
    save: async (key: string, value: string) => {
      secretMap.set(key, value);
    },
    delete: async (key: string) => {
      secretMap.delete(key);
    },
  };

  const host1 = createDesktopAccountHost({
    dataRoot,
    credentials,
    fetch: slackAwareFetch,
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => host1.dispose());

  const host2 = createDesktopAccountHost({
    dataRoot,
    credentials,
    fetch: slackAwareFetch,
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => host2.dispose());

  const saved = await host1.service.run({
    type: "save",
    draft: {
      kind: "slack",
      label: "Team Slack",
      settings: { channels: [{ id: SLACK_CHANNEL, label: "releases" }] },
    },
    secret: { token: OLD_TOKEN },
  });
  assert.equal(saved.ok, true);
  const slackId = saved.ok ? saved.accountId! : "";
  await host1.service.run({ type: "setProject", accountId: slackId, project: workspacePath, enabled: true });

  // Host 1 starts Check using OLD_TOKEN ("OldTeam / alice") and pauses right before committing identity:
  const staleCheckPromise = host1.service.run({ type: "check", accountId: slackId });
  await enteredSlackCheck;

  // Host 2 replaces the Slack token with NEW_TOKEN while settings stay identical:
  const replaced = await host2.service.run({
    type: "save",
    accountId: slackId,
    draft: {
      kind: "slack",
      label: "Team Slack",
      settings: { channels: [{ id: SLACK_CHANNEL, label: "releases" }] },
    },
    secret: { token: NEW_TOKEN },
  });
  assert.equal(replaced.ok, true);

  // Release Host 1's delayed Check — it MUST fail closed without committing "OldTeam / alice" onto NEW_TOKEN!
  resolveRelease();
  const staleCheck = await staleCheckPromise;
  assert.equal(staleCheck.ok, false, "stale Slack check must fail closed after another host replaced the Slack token");

  const stateAfterStale = await host2.service.getState(workspacePath);
  const slackView = stateAfterStale.accounts.find((a) => a.account.id === slackId)!;
  assert.equal(
    slackView.account.identity,
    undefined,
    "stale Slack check must NOT bind OldTeam / alice onto the replaced Slack token",
  );

  const freshCheck = await host2.service.run({ type: "check", accountId: slackId });
  assert.equal(freshCheck.ok, true);
  const verifiedSummary = (await host2.summariesFor(workspacePath)).find((e) => e.id === slackId)!;
  assert.equal(verifiedSummary.senderIdentity, "NewTeam / bob");
});

test("setProject serializes under transition lock and concurrent or stale-draft save never restores revoked project membership", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-r4-setproject-race-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspacePath = join(root, "workspace");
  await mkdir(workspacePath, { recursive: true });

  // ── 1. Desktop packages/server: concurrent save vs cross-host setProject revocation ──
  const serverDataRoot = join(root, "server-data");
  const serverSecrets = new Map<string, string>();
  let pauseServerSave = false;
  let resolveServerSaveEntered!: () => void;
  const serverSaveEntered = new Promise<void>((r) => {
    resolveServerSaveEntered = r;
  });
  let resolveServerSaveRelease!: () => void;
  const serverSaveRelease = new Promise<void>((r) => {
    resolveServerSaveRelease = r;
  });

  const hostSave = createDesktopAccountHost({
    dataRoot: serverDataRoot,
    credentials: {
      load: async (key: string) => serverSecrets.get(key) ?? null,
      save: async (key: string, value: string) => {
        if (pauseServerSave) {
          pauseServerSave = false;
          resolveServerSaveEntered();
          await serverSaveRelease;
        }
        serverSecrets.set(key, value);
      },
      delete: async (key: string) => {
        serverSecrets.delete(key);
      },
    },
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => hostSave.dispose());

  const hostRevoke = createDesktopAccountHost({
    dataRoot: serverDataRoot,
    credentials: {
      load: async (key: string) => serverSecrets.get(key) ?? null,
      save: async (key: string, value: string) => {
        serverSecrets.set(key, value);
      },
      delete: async (key: string) => {
        serverSecrets.delete(key);
      },
    },
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => hostRevoke.dispose());

  const created = await hostSave.service.run({
    type: "save",
    draft: {
      kind: "slack",
      label: "Initial Label",
      settings: { channels: [{ id: SLACK_CHANNEL, label: "releases" }] },
    },
    secret: { token: SLACK_TOKEN },
  });
  assert.equal(created.ok, true);
  const slackId = created.ok ? created.accountId! : "";
  await hostSave.service.run({ type: "setProject", accountId: slackId, project: workspacePath, enabled: true });
  assert.equal((await hostRevoke.summariesFor(workspacePath)).length, 1);

  pauseServerSave = true;
  const savePromise = hostSave.service.run({
    type: "save",
    accountId: slackId,
    draft: {
      kind: "slack",
      label: "Renamed Label",
      settings: { channels: [{ id: SLACK_CHANNEL, label: "releases" }] },
    },
  });
  await serverSaveEntered;

  // Start cross-host revocation while hostSave is mid-flight inside saveSecret:
  const revokePromise = hostRevoke.service.run({
    type: "setProject",
    accountId: slackId,
    project: workspacePath,
    enabled: false,
  });
  // Give revokePromise a turn to run if unserialized:
  await new Promise((r) => setTimeout(r, 30));
  resolveServerSaveRelease();

  const [saveRes, revokeRes] = await Promise.all([savePromise, revokePromise]);
  assert.equal(saveRes.ok, true);
  assert.equal(revokeRes.ok, true);
  assert.deepEqual(
    await hostRevoke.summariesFor(workspacePath),
    [],
    "concurrent server save must NOT restore project membership revoked by another host",
  );

  // ── 2. packages/services: both concurrent save vs revocation AND stale draft.projects on save ──
  const servicesDataRoot = join(root, "services-data");
  const store = createAccountStore({ dataRoot: () => servicesDataRoot });
  const baseSecrets = createAccountSecretStore({
    filePath: join(root, "services-creds.json"),
    cipher: createCredentialCipherProvider({
      encryption: {
        encrypt: async (plain: string) => Buffer.from(`os:${plain}`, "utf8").toString("base64"),
        decrypt: async (enc: string) => Buffer.from(enc, "base64").toString("utf8").slice(3),
      },
    }),
  });

  let pauseServicesSave = false;
  let resolveServicesEntered!: () => void;
  const servicesEntered = new Promise<void>((r) => {
    resolveServicesEntered = r;
  });
  let resolveServicesRelease!: () => void;
  const servicesRelease = new Promise<void>((r) => {
    resolveServicesRelease = r;
  });

  const slowSecrets: typeof baseSecrets = {
    load: (k, id) => baseSecrets.load(k, id),
    remove: (id, fields) => baseSecrets.remove(id, fields),
    save: async (k, id, v) => {
      if (pauseServicesSave) {
        pauseServicesSave = false;
        resolveServicesEntered();
        await servicesRelease;
      }
      return baseSecrets.save(k, id, v);
    },
  };

  const svcSave = createOAuthAccountService({
    store,
    secrets: slowSecrets,
    host: createOAuthAccountHost({ store, secrets: slowSecrets, isOffline: async () => false }),
  });
  t.after(() => svcSave.dispose());

  const svcRevoke = createOAuthAccountService({
    store,
    secrets: baseSecrets,
    host: createOAuthAccountHost({ store, secrets: baseSecrets, isOffline: async () => false }),
  });
  t.after(() => svcRevoke.dispose());

  const gCreated = await svcSave.run({
    type: "save",
    draft: {
      kind: "google",
      label: "Services Project Race",
      projects: [workspacePath],
      settings: { clientId: GOOGLE_CLIENT, scopes: ["openid", "email", "https://www.googleapis.com/auth/gmail.readonly"] },
    },
    secret: { clientSecret: GOOGLE_SECRET },
  });
  assert.equal(gCreated.ok, true);
  const gId = gCreated.ok ? gCreated.accountId! : "";

  pauseServicesSave = true;
  const svcSavePromise = svcSave.run({
    type: "save",
    accountId: gId,
    draft: {
      kind: "google",
      label: "Services Renamed",
      settings: { clientId: GOOGLE_CLIENT, scopes: ["openid", "email", "https://www.googleapis.com/auth/gmail.readonly"] },
    },
    secret: { clientSecret: GOOGLE_SECRET },
  });
  await servicesEntered;

  const svcRevokePromise = svcRevoke.run({
    type: "setProject",
    accountId: gId,
    project: workspacePath,
    enabled: false,
  });
  await new Promise((r) => setTimeout(r, 30));
  resolveServicesRelease();

  await Promise.all([svcSavePromise, svcRevokePromise]);
  assert.deepEqual(
    (await store.read()).accounts.find((a) => a.id === gId)?.projects,
    [],
    "concurrent services save must NOT restore revoked project membership",
  );

  // Also verify stale draft.projects from an earlier getState() cannot re-enable a project revoked on another host:
  await svcRevoke.run({ type: "setProject", accountId: gId, project: workspacePath, enabled: true });
  const staleState = await svcSave.getState();
  const staleAccountDraft = staleState.accounts.find((a) => a.account.id === gId)!.account;
  assert.deepEqual(staleAccountDraft.projects, [workspacePath]);

  await svcRevoke.run({ type: "setProject", accountId: gId, project: workspacePath, enabled: false });
  assert.deepEqual((await store.read()).accounts.find((a) => a.id === gId)?.projects, []);

  const staleEdit = await svcSave.run({
    type: "save",
    accountId: gId,
    draft: { ...staleAccountDraft, label: "Edited With Stale Draft" },
  });
  assert.equal(staleEdit.ok, true);
  assert.deepEqual(
    (await store.read()).accounts.find((a) => a.id === gId)?.projects,
    [],
    "editing an existing account with stale draft.projects must NOT restore revoked project membership",
  );
});


test("slack_history lazy auth.test identity discovery is CAS-fenced against cross-host token replacement and never pins identity A onto token B", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-r5-slack-history-cas-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = join(root, "data");
  const workspacePath = join(root, "workspace");
  const watcherFilePath = join(root, "proactive-watcher.json");
  await mkdir(workspacePath, { recursive: true });
  const now = at(9, 15);
  let clock = now;
  await createRoomBoard(dataRoot, workspacePath, now - 60_000);

  const oauth = await startTestOAuthServices({
    clientIds: { microsoft: MS_CLIENT, google: GOOGLE_CLIENT },
    googleClientSecret: GOOGLE_SECRET,
  });
  t.after(() => oauth.close());

  const prevTestBase = process.env[TEST_BASE_ENV];
  process.env[TEST_BASE_ENV] = oauth.base;
  t.after(() => {
    if (prevTestBase === undefined) delete process.env[TEST_BASE_ENV];
    else process.env[TEST_BASE_ENV] = prevTestBase;
  });

  const OLD_TOKEN = "xoxb-r5-old-slack-token-1757";
  const NEW_TOKEN = "xoxb-r5-new-slack-token-1757";

  let resolveEnteredAuthTest!: () => void;
  const enteredAuthTest = new Promise<void>((r) => {
    resolveEnteredAuthTest = r;
  });
  let resolveReleaseAuthTest!: () => void;
  const releaseAuthTest = new Promise<void>((r) => {
    resolveReleaseAuthTest = r;
  });
  let pauseOldAuthTest = true;

  const slackCasFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const authHeader = new Headers(init?.headers).get("authorization") ?? "";
    const isOld = authHeader === `Bearer ${OLD_TOKEN}`;
    if (url.includes("/slack/auth.test")) {
      const body = isOld
        ? { ok: true, team: "OldTeam", user: "alice", team_id: "T_OLD", user_id: "U_ALICE" }
        : { ok: true, team: "NewTeam", user: "bob", team_id: "T_NEW", user_id: "U_BOB" };
      const res = new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      if (isOld && pauseOldAuthTest) {
        pauseOldAuthTest = false;
        resolveEnteredAuthTest();
        await releaseAuthTest;
      }
      return res;
    }
    if (url.includes("/slack/conversations.history")) {
      const currentTs = ((clock - 600_000) / 1_000).toFixed(6);
      return new Response(
        JSON.stringify({
          ok: true,
          messages: [{ type: "message", ts: currentTs, user: "U_OPS", text: "Urgent release blocker needs reply?" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return globalThis.fetch(input, init);
  };

  const secretMap = new Map<string, string>();
  const credentials = {
    load: async (key: string) => secretMap.get(key) ?? null,
    save: async (key: string, value: string) => {
      secretMap.set(key, value);
    },
    delete: async (key: string) => {
      secretMap.delete(key);
    },
  };

  const host1 = new ServerAccountConnectorsService({
    dataRoot,
    credentials,
    fetch: slackCasFetch,
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => host1.dispose());

  const host2 = new ServerAccountConnectorsService({
    dataRoot,
    credentials,
    fetch: slackCasFetch,
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => host2.dispose());

  const saved = await host1.run(workspacePath, {
    type: "save",
    draft: {
      kind: "slack",
      label: "Team Slack",
      settings: { channels: [{ id: SLACK_CHANNEL, label: "releases" }] },
    },
    secret: { token: OLD_TOKEN },
  });
  assert.equal(saved.ok, true);
  const slackId = saved.ok ? saved.accountId! : "";
  await host1.run(workspacePath, { type: "setProject", accountId: slackId, project: workspacePath, enabled: true });

  await writeFile(
    watcherFilePath,
    JSON.stringify({
      ...emptyProactiveWatcherFile(now - 7_200_000),
      enabled: true,
      intervalHours: 1,
      morningHour: 8,
      topics: ["release"],
      room: { workspacePath, roomId: "room_briefs" },
      lastCheckAt: now - 7_200_000,
    } satisfies ProactiveWatcherFile),
    { mode: 0o600 },
  );

  const source1 = createProactiveWatcherAccountSource({
    summariesFor: (projectKey) => host1.summariesFor(projectKey),
    accountConnector: (params, binding) => host1.handleAgentRequest(params, binding),
  });
  assert.ok(source1);
  const watcher1 = createProactiveWatcherService({
    filePath: watcherFilePath,
    sources: [source1],
    summariesFor: (projectKey) => host1.summariesFor(projectKey),
    timers: { now: () => clock, every: () => ({ stop: () => undefined }) },
    deliver: (brief, room, context) =>
      deliverProactiveWatcherBrief({
        dataRoot,
        room,
        body: brief,
        ...(context?.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
        now: () => clock,
      }),
    executeAction: async () => undefined,
  });
  t.after(() => watcher1.dispose());

  // Host 1 starts checkNow(); slack_history calls auth.test with OLD_TOKEN ("OldTeam / alice") and pauses:
  const staleCheckPromise = watcher1.checkNow();
  await enteredAuthTest;

  // Meanwhile Host 2 replaces OLD_TOKEN with NEW_TOKEN ("NewTeam / bob"):
  const replaced = await host2.run(workspacePath, {
    type: "save",
    accountId: slackId,
    draft: {
      kind: "slack",
      label: "Team Slack",
      settings: { channels: [{ id: SLACK_CHANNEL, label: "releases" }] },
    },
    secret: { token: NEW_TOKEN },
  });
  assert.equal(replaced.ok, true);

  // Resume Host 1's slack_history: lazy identity discovery MUST fail closed with conflict!
  resolveReleaseAuthTest();
  const firstCheck = await staleCheckPromise;

  const stateAfterStale = await host2.getState(workspacePath);
  const storedSlack = stateAfterStale.accounts.find((a) => a.account.id === slackId)!;
  assert.equal(
    storedSlack.account.identity,
    undefined,
    "stale slack_history auth.test must NOT persist OldTeam / alice onto accounts.json after token replacement",
  );
  assert.equal(firstCheck.sent, false, "stale slack_history must fail closed instead of briefing stale channel items");
  assert.deepEqual(
    (await watcher1.getWatcher()).file?.pendingActions ?? [],
    [],
    "watcher must NOT pin a proposed Slack action to OldTeam / alice paired with NEW_TOKEN's revision",
  );

  // Subsequent check on Host 2 with NEW_TOKEN cleanly discovers "NewTeam / bob" and proposes coherent action:
  clock += 2 * 3_600_000;
  const source2 = createProactiveWatcherAccountSource({
    summariesFor: (projectKey) => host2.summariesFor(projectKey),
    accountConnector: (params, binding) => host2.handleAgentRequest(params, binding),
  });
  assert.ok(source2);
  const watcher2 = createProactiveWatcherService({
    filePath: watcherFilePath,
    sources: [source2],
    summariesFor: (projectKey) => host2.summariesFor(projectKey),
    timers: { now: () => clock, every: () => ({ stop: () => undefined }) },
    deliver: (brief, room, context) =>
      deliverProactiveWatcherBrief({
        dataRoot,
        room,
        body: brief,
        ...(context?.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
        now: () => clock,
      }),
    executeAction: async () => undefined,
  });
  t.after(() => watcher2.dispose());

  const freshCheck = await watcher2.checkNow();
  assert.equal(freshCheck.sent, true);
  const freshSummary = (await host2.summariesFor(workspacePath)).find((s) => s.id === slackId)!;
  assert.equal(freshSummary.senderIdentity, "NewTeam / bob");
  const proposed = (await watcher2.getWatcher()).file?.pendingActions[0];
  assert.equal(proposed?.target?.type, "account_slack");
  if (proposed?.target?.type === "account_slack") {
    assert.equal(proposed.target.accountIdentity, "NewTeam / bob");
    assert.equal(proposed.target.accountRevision, freshSummary.revision);
  }
});

test("OAuth sign-in failure cleanup serializes clearOAuthSignInClaim under transition lock so failed attempt A never unlinks active claim B in server or services", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-r5-signin-claim-cleanup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspacePath = join(root, "workspace");
  await mkdir(workspacePath, { recursive: true });

  const liveIdentity = {
    microsoft: "bob@contoso.test",
    google: "bob@gmail.fixture",
  };
  const oauth = await startTestOAuthServices({
    clientIds: { microsoft: MS_CLIENT, google: GOOGLE_CLIENT },
    googleClientSecret: GOOGLE_SECRET,
    identity: {
      get microsoft() {
        return liveIdentity.microsoft;
      },
      get google() {
        return liveIdentity.google;
      },
    },
  });
  t.after(() => oauth.close());

  const prevTestBase = process.env[TEST_BASE_ENV];
  process.env[TEST_BASE_ENV] = oauth.base;
  t.after(() => {
    if (prevTestBase === undefined) delete process.env[TEST_BASE_ENV];
    else process.env[TEST_BASE_ENV] = prevTestBase;
  });

  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  // ── 1. packages/server (Google): failed sign-in A cleanup vs Host B startSignIn transition lock ──
  const serverDataRoot = join(root, "server-data");
  const serverSecretMap = new Map<string, string>();
  const gUserInfoPaused = deferred();
  const gUserInfoFailRelease = deferred();
  let failGoogleAttemptA = true;
  let interceptHostBStartSignIn = false;
  let serverCleanupRanDuringLock = false;
  let serverClaimDuringLock: { attemptId?: string } | null = null;

  const hostA = new ServerAccountConnectorsService({
    dataRoot: serverDataRoot,
    credentials: {
      load: async (key) => serverSecretMap.get(key) ?? null,
      save: async (key, value) => {
        serverSecretMap.set(key, value);
      },
      delete: async (key) => {
        serverSecretMap.delete(key);
      },
    },
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/google/userinfo") && failGoogleAttemptA) {
        failGoogleAttemptA = false;
        gUserInfoPaused.resolve();
        await gUserInfoFailRelease.promise;
        return new Response(JSON.stringify({ error: "server_error" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      return globalThis.fetch(input, init);
    },
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => hostA.dispose());

  let googleId = "";
  const hostB = new ServerAccountConnectorsService({
    dataRoot: serverDataRoot,
    credentials: {
      load: async (key) => {
        const val = serverSecretMap.get(key) ?? null;
        if (interceptHostBStartSignIn) {
          interceptHostBStartSignIn = false;
          // Host B currently holds the transition lock inside startSignIn right before writing claim B!
          // Release Host A's userinfo 500 failure and verify Host A's catch CANNOT unlink the claim file while Host B holds the lock.
          gUserInfoFailRelease.resolve();
          const settled = await Promise.race([
            hostA.waitForSignIn(googleId).then(() => true),
            new Promise<boolean>((r) => setTimeout(() => r(false), 50)),
          ]);
          serverCleanupRanDuringLock = settled;
          serverClaimDuringLock = await readOAuthSignInClaim(hostB.accountsFile, googleId);
        }
        return val;
      },
      save: async (key, value) => {
        serverSecretMap.set(key, value);
      },
      delete: async (key) => {
        serverSecretMap.delete(key);
      },
    },
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => hostB.dispose());

  const gSaved = await hostA.run(workspacePath, {
    type: "save",
    draft: {
      kind: "google",
      label: "Google Cleanup Fence",
      settings: {
        clientId: GOOGLE_CLIENT,
        scopes: ["openid", "email", "https://www.googleapis.com/auth/gmail.readonly"],
      },
    },
    secret: { clientSecret: GOOGLE_SECRET },
  });
  assert.equal(gSaved.ok, true);
  googleId = gSaved.ok ? gSaved.accountId! : "";

  const gStartA = await hostA.startSignIn(googleId);
  assert.equal(gStartA.state, "pending");
  if (gStartA.state === "pending") await completeSignInInBrowser(gStartA.authorizeUrl);
  await gUserInfoPaused.promise;

  interceptHostBStartSignIn = true;
  const gStartB = await hostB.startSignIn(googleId);
  assert.equal(gStartB.state, "pending");
  await hostA.waitForSignIn(googleId);

  assert.equal(
    serverCleanupRanDuringLock,
    false,
    "server sign-in failure cleanup must wait for transition lock instead of unlinking claim file unlocked",
  );
  assert.notEqual(
    serverClaimDuringLock,
    null,
    "server claim file must remain intact while Host B holds transition lock",
  );
  const serverClaimAfterA = await readOAuthSignInClaim(hostB.accountsFile, googleId);
  assert.ok(serverClaimAfterA?.attemptId, "Host B's active claim must remain intact after failed attempt A settles");

  if (gStartB.state === "pending") await completeSignInInBrowser(gStartB.authorizeUrl);
  await hostB.waitForSignIn(googleId);
  const gFinalStatus = await hostB.signInStatus(googleId);
  assert.equal(gFinalStatus.state, "done");
  if (gFinalStatus.state === "done") assert.equal(gFinalStatus.identity, "bob@gmail.fixture");

  // ── 2. packages/services (Microsoft 365): failed sign-in A cleanup vs Host B startSignIn transition lock ──
  const servicesRoot = join(root, "services-data");
  await mkdir(servicesRoot, { recursive: true });
  const storeA = createAccountStore({ dataRoot: () => servicesRoot });
  const storeB = createAccountStore({ dataRoot: () => servicesRoot });
  const accountsPath = storeA.filePath;
  const baseSecrets = createAccountSecretStore({
    filePath: join(servicesRoot, "secrets.json"),
    cipher: createCredentialCipherProvider({
      encryption: {
        encrypt: async (plain: string) => Buffer.from(`os:${plain}`, "utf8").toString("base64"),
        decrypt: async (enc: string) => Buffer.from(enc, "base64").toString("utf8").slice(3),
      },
    }),
  });

  const msMePaused = deferred();
  const msMeFailRelease = deferred();
  let failMsAttemptA = true;
  let interceptSvcBStartSignIn = false;
  let servicesClaimDuringLock: { attemptId?: string } | null = null;

  const msFetchA: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/microsoft/graph/v1.0/me") && failMsAttemptA) {
      failMsAttemptA = false;
      msMePaused.resolve();
      await msMeFailRelease.promise;
      return new Response(JSON.stringify({ error: { message: "Graph unavailable" } }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    }
    return globalThis.fetch(input, init);
  };

  const svcHostA = createOAuthAccountHost({
    store: storeA,
    secrets: baseSecrets,
    fetch: msFetchA,
    isOffline: async () => false,
    testBase: oauth.base,
  });
  const svcA = createOAuthAccountService({
    store: storeA,
    secrets: baseSecrets,
    host: svcHostA,
    fetch: msFetchA,
    testBase: oauth.base,
  });
  t.after(() => svcA.dispose());

  let msId = "";
  const wrappedSecretsB: typeof baseSecrets = {
    ...baseSecrets,
    load: async (kind, id) => {
      const loaded = await baseSecrets.load(kind, id);
      if (interceptSvcBStartSignIn) {
        interceptSvcBStartSignIn = false;
        msMeFailRelease.resolve();
        await new Promise((r) => setTimeout(r, 50));
        servicesClaimDuringLock = await readOAuthSignInClaim(accountsPath, msId);
      }
      return loaded;
    },
  };
  const svcHostB = createOAuthAccountHost({
    store: storeB,
    secrets: wrappedSecretsB,
    isOffline: async () => false,
    testBase: oauth.base,
  });
  const svcB = createOAuthAccountService({
    store: storeB,
    secrets: wrappedSecretsB,
    host: svcHostB,
    testBase: oauth.base,
  });
  t.after(() => svcB.dispose());

  const msCreated = await svcA.run({
    type: "save",
    draft: {
      kind: "microsoft365",
      label: "Contoso Cleanup Fence",
      projects: [workspacePath],
      settings: {
        clientId: MS_CLIENT,
        tenant: "common",
        scopes: ["offline_access", "User.Read", "Mail.Read"],
      },
    },
  });
  assert.equal(msCreated.ok, true);
  msId = msCreated.ok ? msCreated.accountId! : "";

  const msStartA = await svcA.startSignIn(msId);
  assert.equal(msStartA.state, "pending");
  if (msStartA.state === "pending") {
    await completeSignInInBrowser(msStartA.authorizeUrl);
  }
  await msMePaused.promise;

  interceptSvcBStartSignIn = true;
  const msStartB = await svcB.startSignIn(msId);
  assert.equal(msStartB.state, "pending");

  for (let i = 0; i < 100; i += 1) {
    if ((await svcA.signInStatus(msId)).state !== "pending") break;
    await new Promise((r) => setTimeout(r, 20));
  }

  assert.notEqual(
    servicesClaimDuringLock,
    null,
    "services sign-in failure cleanup must wait for transition lock instead of unlinking claim file while Host B holds lock",
  );
  const servicesClaimAfterA = await readOAuthSignInClaim(accountsPath, msId);
  assert.ok(servicesClaimAfterA?.attemptId, "services Host B active claim must survive Attempt A failure cleanup");

  if (msStartB.state === "pending") {
    await completeSignInInBrowser(msStartB.authorizeUrl);
  }
  for (let i = 0; i < 100; i += 1) {
    if ((await svcB.signInStatus(msId)).state === "done") break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const msFinal = await svcB.signInStatus(msId);
  assert.equal(msFinal.state, "done");
  if (msFinal.state === "done") assert.equal(msFinal.identity, "bob@contoso.test");
});

async function startAuthRecordingSmtpServer(expectedUser: string, expectedPassword: string) {
  const authAttempts: Array<{ user: string; password: string }> = [];
  const messages: Array<{ from: string; to: string[]; data: string }> = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let authenticated = false;
    let envelope: { from: string; to: string[] } | null = null;
    let data: string[] | null = null;
    let buffer = "";
    const send = (line: string) => socket.write(`${line}\r\n`);
    send("220 fixture.test ESMTP");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const end = buffer.indexOf("\r\n");
        if (end < 0) break;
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
          socket.write("250-fixture.test\r\n250-AUTH PLAIN\r\n250 8BITMIME\r\n");
        } else if (upper.startsWith("AUTH PLAIN ")) {
          const [, user = "", password = ""] = Buffer.from(line.slice(11), "base64").toString("utf8").split("\u0000");
          authAttempts.push({ user, password });
          if (user === expectedUser && password === expectedPassword) {
            authenticated = true;
            send("235 2.7.0 Authentication successful");
          } else {
            send("535 5.7.8 Authentication credentials invalid");
          }
        } else if (upper.startsWith("MAIL FROM:")) {
          if (!authenticated) send("530 5.7.0 Authentication required");
          else {
            envelope = { from: line.slice(10).replace(/[<>]/gu, ""), to: [] };
            send("250 2.1.0 OK");
          }
        } else if (upper.startsWith("RCPT TO:")) {
          envelope?.to.push(line.slice(8).replace(/[<>]/gu, ""));
          send(envelope ? "250 2.1.5 OK" : "503 5.5.1 MAIL first");
        } else if (upper === "DATA") {
          if (!envelope || envelope.to.length === 0) send("503 5.5.1 RCPT first");
          else {
            data = [];
            send("354 End data with <CR><LF>.<CR><LF>");
          }
        } else if (upper === "QUIT") {
          send("221 2.0.0 Bye");
          socket.end();
        } else {
          send("502 5.5.2 Command not implemented");
        }
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: (server.address() as { port: number }).port,
    authAttempts,
    messages,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

test("concurrent mail save never leaks new password to old SMTP server during unpinned AccountWrite", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-r6-torn-smtp-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = join(root, "data");
  const workspacePath = join(root, "work");
  await mkdir(workspacePath, { recursive: true });

  const OLD_PW = "old-smtp-secret-r6";
  const NEW_PW = "new-smtp-secret-r6";
  const imap = await startTestImapServer({
    username: MAIL_USER,
    password: OLD_PW,
    mailboxes: { INBOX: [] },
  });
  t.after(() => imap.close());
  const oldSmtp = await startAuthRecordingSmtpServer(MAIL_USER, OLD_PW);
  t.after(() => oldSmtp.close());
  const newSmtp = await startAuthRecordingSmtpServer(MAIL_USER, NEW_PW);
  t.after(() => newSmtp.close());

  const secretWritten = deferredBarrier();
  const releaseSecretSave = deferredBarrier();
  let pauseNextSecretSave = false;
  const secretsMap = new Map<string, string>();
  const credentials = {
    load: async (key: string) => secretsMap.get(key) ?? null,
    save: async (key: string, value: string) => {
      secretsMap.set(key, value);
      if (pauseNextSecretSave) {
        pauseNextSecretSave = false;
        secretWritten.resolve();
        await releaseSecretSave.promise;
      }
    },
    delete: async (key: string) => {
      secretsMap.delete(key);
    },
  };

  const hostA = createDesktopAccountHost({
    dataRoot,
    credentials,
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => hostA.dispose());
  const hostB = createDesktopAccountHost({
    dataRoot,
    credentials,
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => hostB.dispose());

  const created = await hostA.service.run({
    type: "save",
    draft: {
      kind: "mail",
      label: "Atomic Mail",
      settings: {
        address: MAIL_USER,
        username: MAIL_USER,
        imap: { host: "127.0.0.1", port: imap.port, security: "none" },
        smtp: { host: "127.0.0.1", port: oldSmtp.port, security: "none" },
        mailboxes: ["INBOX"],
      },
    },
    secret: { password: OLD_PW },
  });
  assert.equal(created.ok, true);
  const mailId = created.ok ? created.accountId! : "";
  await hostA.service.run({ type: "setProject", accountId: mailId, project: workspacePath, enabled: true });

  pauseNextSecretSave = true;
  const savePromise = hostA.service.run({
    type: "save",
    accountId: mailId,
    draft: {
      kind: "mail",
      label: "Atomic Mail",
      settings: {
        address: MAIL_USER,
        username: MAIL_USER,
        imap: { host: "127.0.0.1", port: imap.port, security: "none" },
        smtp: { host: "127.0.0.1", port: newSmtp.port, security: "none" },
        mailboxes: ["INBOX"],
      },
    },
    secret: { password: NEW_PW },
  });
  await secretWritten.promise;

  // At this exact instant NEW_PW is already written to credentials, while accounts.json still points at oldSmtp.port!
  // Issue an ordinary unpinned interactive AccountWrite (no expectedRevision / expectedSenderIdentity).
  const unpinnedSendPromise = hostB.handleAgentRequest(
    {
      requestId: "req-r6-unpinned-mail",
      sessionId: "interactive-agent",
      workspace: { workspacePath, workspaceKey: workspacePath },
      account: mailId,
      call: {
        tool: "write",
        request: {
          operation: "mail_send",
          to: ["colleague@fixture.test"],
          subject: "Atomic snapshot test",
          body: "Must never send new password to old SMTP host.",
        },
      },
    },
    { workspaceKey: workspacePath, remote: false },
  );

  // Give any lock-free reader window time to run while save holds the transition lock.
  await new Promise((r) => setTimeout(r, 40));
  releaseSecretSave.resolve();

  const [saveOutcome, sendOutcome] = await Promise.all([savePromise, unpinnedSendPromise]);
  assert.equal(saveOutcome.ok, true);
  assert.equal(
    oldSmtp.authAttempts.some((attempt) => attempt.password === NEW_PW),
    false,
    "must NEVER transmit NEW_PW to oldSmtp",
  );
  assert.deepEqual(oldSmtp.authAttempts, [], "oldSmtp must receive zero auth attempts once save holds transition lock");
  assert.equal(
    newSmtp.authAttempts.some((attempt) => attempt.password === OLD_PW),
    false,
    "must NEVER transmit OLD_PW to newSmtp",
  );
  assert.equal(sendOutcome.ok, true, "unpinned mail_send after save lock release should succeed cleanly against newSmtp");
  assert.deepEqual(
    newSmtp.authAttempts.map((attempt) => attempt.password),
    [NEW_PW],
  );
});

test("Slack token rotation with identical displayed identity during delayed conversations.history does not attribute old history to new revision", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-r6-slack-same-identity-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = join(root, "data");
  const workspacePath = join(root, "work");
  await mkdir(workspacePath, { recursive: true });
  await createRoomBoard(dataRoot, workspacePath, at(8));

  const TOKEN_OLD = "xoxb-r6-same-id-old-token";
  const TOKEN_NEW = "xoxb-r6-same-id-new-token";
  const historyStarted = deferredBarrier();
  const releaseHistory = deferredBarrier();

  const slackServer = createHttpServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString("utf8");
    const form = new URLSearchParams(body);
    const auth = req.headers.authorization ?? "";
    const isOld = auth === `Bearer ${TOKEN_OLD}`;
    const isNew = auth === `Bearer ${TOKEN_NEW}`;
    res.setHeader("content-type", "application/json");
    if (!isOld && !isNew) {
      res.end(JSON.stringify({ ok: false, error: "invalid_auth" }));
      return;
    }
    if (req.url === "/slack/auth.test") {
      // Both tokens have the EXACT SAME displayed Slack identity ("SameTeam / release-bot")!
      res.end(JSON.stringify({ ok: true, team: "SameTeam", user: "release-bot", team_id: "T_SAME", user_id: "U_BOT" }));
      return;
    }
    if (req.url === "/slack/conversations.info") {
      res.end(JSON.stringify({ ok: true, channel: { id: form.get("channel"), name: "releases" } }));
      return;
    }
    if (req.url === "/slack/conversations.history") {
      if (isOld) {
        historyStarted.resolve();
        await releaseHistory.promise;
        res.end(
          JSON.stringify({
            ok: true,
            messages: [
              {
                ts: `${Math.floor(at(9, 15) / 1000)}.000100`,
                user: "U_PEER",
                text: "Release blocker: urgent approval needed today, please reply?",
              },
            ],
            has_more: false,
          }),
        );
        return;
      }
      res.end(JSON.stringify({ ok: true, messages: [], has_more: false }));
      return;
    }
    res.end(JSON.stringify({ ok: false, error: "unknown_method" }));
  });
  slackServer.listen(0, "127.0.0.1");
  await once(slackServer, "listening");
  t.after(() => new Promise<void>((resolve) => slackServer.close(() => resolve())));
  const slackBase = `http://127.0.0.1:${(slackServer.address() as { port: number }).port}`;

  const prevTestBase = process.env[TEST_BASE_ENV];
  process.env[TEST_BASE_ENV] = slackBase;
  t.after(() => {
    if (prevTestBase === undefined) delete process.env[TEST_BASE_ENV];
    else process.env[TEST_BASE_ENV] = prevTestBase;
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

  const hostA = createDesktopAccountHost({
    dataRoot,
    credentials,
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => hostA.dispose());
  const hostB = createDesktopAccountHost({
    dataRoot,
    credentials,
    isOffline: async () => false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(() => hostB.dispose());

  // Save with TOKEN_OLD without running check first so slack_history performs lazy auth.test discovery.
  const saved = await hostA.service.run({
    type: "save",
    draft: {
      kind: "slack",
      label: "SameTeam Slack",
      settings: {
        channels: [{ id: SLACK_CHANNEL, label: "releases" }],
      },
    },
    secret: { token: TOKEN_OLD },
  });
  assert.equal(saved.ok, true);
  const slackId = saved.ok ? saved.accountId! : "";
  await hostA.service.run({ type: "setProject", accountId: slackId, project: workspacePath, enabled: true });

  const filePath = join(root, "proactive-watcher.json");
  const initialWatcherFile: ProactiveWatcherFile = {
    ...emptyProactiveWatcherFile(at(8)),
    enabled: true,
    intervalHours: 6,
    morningHour: 9,
    topics: ["release"],
    room: { workspacePath, roomId: "room_briefs" },
    lastCheckAt: at(2),
  };
  await writeFile(filePath, JSON.stringify(initialWatcherFile, null, 2), { mode: 0o600 });

  const accountSource = createProactiveWatcherAccountSource({
    summariesFor: hostA.summariesFor,
    accountConnector: hostA.handleAgentRequest,
  });
  assert.ok(accountSource);
  const watcher = createProactiveWatcherService({
    filePath,
    sources: [accountSource],
    summariesFor: hostA.summariesFor,
    timers: { now: () => at(10), every: () => ({ stop: () => undefined }) },
    deliver: (brief, room, context) =>
      deliverProactiveWatcherBrief({
        dataRoot,
        room,
        body: brief,
        ...(context?.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
        now: () => at(10),
      }),
  });
  t.after(() => watcher.dispose());

  const checkPromise = watcher.checkNow();
  await historyStarted.promise;

  // While TOKEN_OLD's conversations.history is delayed in flight, hostB rotates to TOKEN_NEW and runs check,
  // producing the EXACT SAME displayed identity ("SameTeam / release-bot") with a NEW account revision!
  const rotated = await hostB.service.run({
    type: "save",
    accountId: slackId,
    draft: {
      kind: "slack",
      label: "SameTeam Slack",
      settings: {
        channels: [{ id: SLACK_CHANNEL, label: "releases" }],
      },
    },
    secret: { token: TOKEN_NEW },
  });
  assert.equal(rotated.ok, true);
  const checkedNew = await hostB.service.run({ type: "check", accountId: slackId });
  assert.equal(checkedNew.ok, true);
  const newSummary = (await hostB.summariesFor(workspacePath)).find((s) => s.id === slackId)!;
  assert.equal(newSummary.senderIdentity, "SameTeam / release-bot");

  releaseHistory.resolve();
  const checkResult = await checkPromise;
  const watcherView = await watcher.getWatcher();
  assert.equal(
    watcherView.file?.pendingActions.length ?? 0,
    0,
    "must not attribute TOKEN_OLD history to TOKEN_NEW revision even when displayed identity is identical",
  );
  assert.equal(
    checkResult.errors.some((err) => err.includes("changed while checking") || err.includes("changed while reading")),
    true,
    "expected source error noting account changed while checking",
  );
});
