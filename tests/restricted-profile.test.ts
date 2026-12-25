// Run with: pnpm exec tsx --test tests/restricted-profile.test.ts
// Restricted profile (specs/restricted-profile.md): file validation and fail-closed states, expiry,
// the administrator's part, merged requirements, the tool, MCP, web and embed decisions, change,
// history and rollback, the CLI and the private-state coverage of the files. HOME is a scratch folder.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  applyManagedSandboxRequirements,
  clampPermissionMode,
  isMcpServerAllowed,
  parseManagedRequirementsText,
  permissionModeBlockedMessage,
  sandboxRestrictionAuthority,
} from "../packages/shared/src/managed-requirements.ts";
import { loadManagedRequirements } from "../packages/shared/src/managed-requirements-node.ts";
import {
  activeRestrictedProfileExceptions,
  mergeRestrictedProfileRequirements,
  parseRestrictedProfileText,
  resolveRestrictedProfileState,
  restrictedProfileCallRefusal,
  restrictedProfileEmbedDecision,
  restrictedProfileMcpRefusal,
  restrictedProfileRequirements,
  restrictedProfileToolRefusal,
  restrictedProfileWebLayer,
  urlCarriesCredential,
  type RestrictedProfileFile,
  type RestrictedProfileState,
} from "../packages/shared/src/restricted-profile.ts";
import { applyRestrictedProfileChange } from "../packages/shared/src/restricted-profile-change.ts";
import {
  changeRestrictedProfile,
  loadRestrictedProfileState,
  restrictedProfileHistoryPath,
  restrictedProfilePath,
  restrictedProfileView,
} from "../packages/shared/src/restricted-profile-node.ts";
import { evaluateWebDomainPolicy } from "../packages/shared/src/web-domain-policy.ts";
import { isOrvletPrivateStatePath } from "../packages/shared/src/secret-file-paths.ts";
import { runRestrictedProfileCommand } from "../apps/orvlet-cli/packages/cli/src/restricted-profile-command.ts";

const NOW = Date.parse("2026-10-11T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const iso = (ms: number) => new Date(ms).toISOString();
const DUMMY_TOKEN = "ghp_DUMMY1234567890abcdefDUMMY12345678";

function exception(kind: "web" | "connector" | "embed", target: string, createdAt: number, expiresAt: number, id = "1a2b3c4d") {
  return { id: `rpx-${id}`, kind, target, reason: "Synthetic test", createdAt: iso(createdAt), expiresAt: iso(expiresAt) };
}

function state(file: Partial<RestrictedProfileFile> & { exceptions?: unknown[] }, managed?: { required: boolean; userExceptions?: boolean }): RestrictedProfileState {
  return resolveRestrictedProfileState({
    filePath: "/scratch/restricted-profile.json",
    text: JSON.stringify({ version: 1, enabled: true, exceptions: [], ...file }),
    managed: managed ?? null,
  });
}

test("the file validates strictly and an unusable file keeps the profile on with no exceptions", () => {
  assert.equal(parseRestrictedProfileText("{").ok, false);
  assert.equal(parseRestrictedProfileText(JSON.stringify({ version: 1, enabled: true, extra: 1 })).ok, false);
  const tooLong = exception("web", "docs.example.com", NOW, NOW + 91 * DAY);
  assert.match(
    (parseRestrictedProfileText(JSON.stringify({ version: 1, enabled: true, exceptions: [tooLong] })) as { error: string }).error,
    /at most 90 days/u,
  );
  const unnormalized = exception("web", "HTTPS://Docs.Example.com/x", NOW, NOW + DAY);
  assert.equal(parseRestrictedProfileText(JSON.stringify({ version: 1, enabled: true, exceptions: [unnormalized] })).ok, false);

  const broken = resolveRestrictedProfileState({ filePath: "/x", text: "not json" });
  assert.equal(broken.active, true, "an invalid file fails closed");
  assert.deepEqual(broken.exceptions, []);
  assert.match(broken.error ?? "", /not valid JSON/u);
  const missing = resolveRestrictedProfileState({ filePath: "/x" });
  assert.equal(missing.active, false);
  const required = resolveRestrictedProfileState({ filePath: "/x", managed: { required: true } });
  assert.equal(required.active, true, "the administrator can require it without a file");
  const off = state({ enabled: false });
  assert.equal(off.active, false);
});

test("expired exceptions are never applied, and the administrator can switch user exceptions off", () => {
  const live = exception("web", "docs.example.com", NOW - DAY, NOW + DAY, "00000001");
  const stale = exception("web", "old.example.com", NOW - 10 * DAY, NOW - 3 * DAY, "00000002");
  const profile = state({ exceptions: [live, stale] });
  assert.deepEqual(activeRestrictedProfileExceptions(profile, "web", NOW).map((item) => item.target), ["docs.example.com"]);
  const layer = restrictedProfileWebLayer(profile, NOW)!;
  assert.equal(evaluateWebDomainPolicy({ layers: [layer] }, "https://docs.example.com/a").allowed, true);
  assert.equal(evaluateWebDomainPolicy({ layers: [layer] }, "https://old.example.com/a").allowed, false);
  const noUser = state({ exceptions: [live] }, { required: true, userExceptions: false });
  assert.deepEqual(activeRestrictedProfileExceptions(noUser, undefined, NOW), []);
});

test("the profile narrows the administrator's requirements and refusals name it", () => {
  const profile = state({ exceptions: [exception("connector", "github", NOW - DAY, NOW + DAY)] });
  const own = restrictedProfileRequirements(profile, NOW);
  const merged = mergeRestrictedProfileRequirements(null, own);
  assert.deepEqual(merged.allowedPermissionModes, ["build", "edit"]);
  assert.deepEqual(merged.allowedSandboxModes, ["read-only", "workspace-write"]);
  assert.deepEqual(merged.allowedSandboxNetwork, ["off"]);
  assert.deepEqual(merged.mcpServerAllowlist, ["github"]);
  assert.equal(merged.appliedRestrictedProfile, true);
  assert.equal(clampPermissionMode(merged, "yolo"), "build");
  assert.match(permissionModeBlockedMessage("yolo", merged), /restricted profile doesn't allow “Full access”/u);
  assert.equal(sandboxRestrictionAuthority(merged, { network: "on" }), "the restricted profile");
  const policy = applyManagedSandboxRequirements(merged, { mode: "full-access", network: "on", autoApprove: true } as never);
  assert.equal(policy.mode, "read-only");
  assert.equal(policy.network, "off");

  const admin = parseManagedRequirementsText(
    JSON.stringify({ version: 1, allowedPermissionModes: ["build"], mcpServerAllowlist: ["github", "slack"], restrictedProfile: { required: true } }),
  );
  assert.ok(admin.ok);
  const both = mergeRestrictedProfileRequirements(admin.requirements, own);
  assert.deepEqual(both.allowedPermissionModes, ["build"], "the intersection");
  assert.deepEqual(both.mcpServerAllowlist, ["github"]);
  assert.equal(isMcpServerAllowed(both, "slack"), false);
  assert.match(permissionModeBlockedMessage("edit", both), /administrator/u, "edit is the administrator's limit");
});

test("a task reads its own history but no other task's", () => {
  const profile = state({});
  const refused = (tool: string, input: unknown, current?: string) => restrictedProfileCallRefusal(profile, tool, input, NOW, current);
  const own = "sess_own";
  const other = "sess_other";
  for (const [tool, input] of [
    ["SearchSessions", { query: "report" }],
    ["ReadSessionContext", { sessionId: other, query: "report" }],
    ["ReadSessionContext", {}],
    ["Read", { file_path: `task://${other}` }],
    ["Read", { file_path: `  TASK://${other}/` }],
    ["Read", { file_path: `task://${encodeURIComponent(other).replace("o", "%6F")}` }],
    ["Read", { file_path: `attachment://${other}/notes.txt` }],
    ["Grep", { pattern: "x", path: `task://${other}` }],
  ] as const) {
    assert.match(refused(tool, input, own) ?? "", /^Blocked by the restricted profile: Cross-task/u, JSON.stringify(input));
  }
  for (const tool of ["ListWorkflowRuns", "GetWorkflowRun", "ResumeWorkflowRun", "AmendWorkflow"]) {
    assert.match(refused(tool, {}, own) ?? "", /^Blocked by the restricted profile: Workflow runs can belong to other tasks/u, tool);
  }
  for (const tool of ["TeamBoard", "TeamChannel", "TeamDispatch", "TeamElect"]) {
    assert.match(refused(tool, {}, own) ?? "", /^Blocked by the restricted profile: The team board is shared/u, tool);
  }
  for (const tool of ["CreateWorkflow", "TaskOutput", "SendMessage", "TaskStop", "Agent"]) {
    assert.equal(refused(tool, {}, own), null, `${tool} stays within this task`);
  }
  assert.equal(refused("ReadSessionContext", { sessionId: own, query: "report", mode: "raw-history" }, own), null);
  assert.equal(refused("Read", { file_path: `task://${own}` }, own), null);
  assert.equal(refused("Read", { file_path: `attachment://${own}/notes.txt` }, own), null);
  assert.equal(refused("Read", { file_path: "/tmp/report.md" }, own), null);
  assert.equal(refused("Read", { file_path: "skill://review" }, own), null);
  assert.equal(refused("Grep", { pattern: "x", path: "src" }, own), null);
  assert.match(refused("ReadSessionContext", { sessionId: own, query: "report" }) ?? "", /Cross-task/u, "an unknown caller is not its own session");
  assert.equal(restrictedProfileCallRefusal(state({ enabled: false }), "ReadSessionContext", { sessionId: other, query: "x" }, NOW, own), null, "off: nothing is refused");
});

test("tools, connectors and embeds are refused without an exception", () => {
  const profile = state({
    exceptions: [
      exception("connector", "computer-use", NOW - DAY, NOW + DAY, "00000001"),
      exception("connector", "notes", NOW - DAY, NOW + DAY, "00000002"),
      exception("embed", "images.example.com", NOW - DAY, NOW + DAY, "00000003"),
    ],
  });
  for (const tool of ["WebSearch", "app_message_task", "app_start_worker", "app_change_setting", "RemoteExec", "SandboxEnv", "CronCreate", "PluginManager", "IosSimulator"]) {
    assert.match(restrictedProfileToolRefusal(profile, tool, NOW) ?? "", /^Blocked by the restricted profile:/u, tool);
  }
  assert.equal(restrictedProfileToolRefusal(profile, "Read", NOW), null);
  assert.equal(restrictedProfileToolRefusal(profile, "computer_use_click", NOW), null, "the computer-use connector has an exception");
  assert.match(restrictedProfileToolRefusal(state({}), "computer_use_click", NOW) ?? "", /Computer Use is off/u);
  assert.equal(restrictedProfileMcpRefusal(profile, "notes", NOW), null);
  assert.match(restrictedProfileMcpRefusal(profile, "uploader", NOW) ?? "", /connector uploader has no exception/u);
  assert.match(restrictedProfileMcpRefusal(profile, "node_repl", NOW) ?? "", /node_repl/u, "built-in servers need an exception too");
  assert.equal(restrictedProfileEmbedDecision(profile, "https://cdn.images.example.com/a.png", NOW).allowed, true);
  assert.equal(restrictedProfileEmbedDecision(profile, "https://tracker.example.net/p.gif?c=1", NOW).allowed, false);
  assert.equal(restrictedProfileEmbedDecision(profile, `https://images.example.com/a.png?token=${DUMMY_TOKEN}`, NOW).allowed, false);
  assert.equal(restrictedProfileToolRefusal(state({ enabled: false }), "WebSearch", NOW), null, "off: nothing is refused");
});

test("web: only exceptions pass, never a URL carrying a credential, and IP literals only when named", () => {
  const profile = state({
    exceptions: [
      exception("web", "docs.allowed.test", NOW - DAY, NOW + DAY, "00000001"),
      exception("web", "203.0.113.7", NOW - DAY, NOW + DAY, "00000002"),
    ],
  });
  const policy = { layers: [restrictedProfileWebLayer(profile, NOW)!] };
  assert.equal(evaluateWebDomainPolicy(policy, "https://docs.allowed.test/page").allowed, true);
  assert.equal(evaluateWebDomainPolicy(policy, "https://sub.docs.allowed.test/page").allowed, true);
  for (const url of [
    "https://exfil.example.net/collect?d=1",
    "https://docs.allowed.test.evil.net/",
    "http://2130706433/",
    "https://198.51.100.1/",
    `https://docs.allowed.test/page?token=${DUMMY_TOKEN}`,
    `https://docs.allowed.test/page?q=${DUMMY_TOKEN}`,
    `https://docs.allowed.test/${DUMMY_TOKEN}`,
    "https://user:secret@docs.allowed.test/",
    "https://docs.allowed.test/page?api_key=abc123",
  ]) {
    const decision = evaluateWebDomainPolicy(policy, url);
    assert.equal(decision.allowed, false, url);
    assert.match(decision.allowed ? "" : decision.message, /restricted profile/u, url);
  }
  assert.equal(evaluateWebDomainPolicy(policy, "https://203.0.113.7/").allowed, true, "a named IP passes");
  assert.equal(urlCarriesCredential("https://docs.allowed.test/search?q=restricted+profile"), false);
  const empty = { layers: [restrictedProfileWebLayer(state({}), NOW)!] };
  assert.equal(evaluateWebDomainPolicy(empty, "https://example.com/").allowed, false, "an empty exclusive list refuses all");
});

test("changes keep a history, rollback restores the previous version, required profiles cannot be turned off", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-restricted-"));
  try {
    assert.equal((await loadRestrictedProfileState({ home })).active, false);
    assert.ok((await changeRestrictedProfile({ action: "enable" }, { home, now: NOW })).ok);
    const added = await changeRestrictedProfile(
      { action: "add-exception", kind: "web", target: "Docs.Allowed.Test", reason: "API docs", days: 2 },
      { home, now: NOW + 1000 },
    );
    assert.ok(added.ok);
    const id = added.state.exceptions[0]!.id;
    assert.equal(added.state.exceptions[0]!.target, "docs.allowed.test");
    assert.equal(added.state.exceptions[0]!.expiresAt, iso(NOW + 1000 + 2 * DAY));
    assert.equal((await changeRestrictedProfile({ action: "add-exception", kind: "web", target: "x.test", reason: " " }, { home })).ok, false);
    assert.ok((await changeRestrictedProfile({ action: "remove-exception", id }, { home, now: NOW + 2000 })).ok);
    assert.equal((await loadRestrictedProfileState({ home })).exceptions.length, 0);
    const undo = await changeRestrictedProfile({ action: "rollback" }, { home });
    assert.ok(undo.ok);
    assert.deepEqual(undo.state.exceptions.map((item) => item.id), [id], "the removed exception is back");
    assert.ok((await changeRestrictedProfile({ action: "rollback" }, { home })).ok);
    assert.equal((await loadRestrictedProfileState({ home })).exceptions.length, 0);
    assert.ok((await changeRestrictedProfile({ action: "rollback" }, { home })).ok);
    assert.equal((await loadRestrictedProfileState({ home })).active, false, "back to the start: off");
    assert.equal((await changeRestrictedProfile({ action: "rollback" }, { home })).ok, false, "nothing older");

    assert.ok((await changeRestrictedProfile({ action: "enable" }, { home })).ok);
    const refused = await changeRestrictedProfile({ action: "disable" }, { home, managed: { required: true } });
    assert.equal(refused.ok, false);
    assert.match(refused.ok ? "" : refused.error, /administrator requires/u);

    // A damaged file is kept as is (never overwritten) and the profile stays on.
    await writeFile(restrictedProfilePath(home), "{ damaged");
    const damaged = await loadRestrictedProfileState({ home });
    assert.equal(damaged.active, true);
    assert.equal((await changeRestrictedProfile({ action: "disable" }, { home })).ok, false);
    assert.equal(await readFile(restrictedProfilePath(home), "utf8"), "{ damaged");
    const view = await restrictedProfileView({ home });
    assert.ok(view.routes.length >= 8);
    assert.ok(view.historyLength > 0);
    assert.ok((await readFile(restrictedProfileHistoryPath(home), "utf8")).includes('"entries"'));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("the combined loader merges the profile into managed requirements for every enforcement point", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-restricted-"));
  const env = { HOME: home, ORVLET_MANAGED_REQUIREMENTS_FILE: join(home, "absent.json") };
  try {
    const before = await loadManagedRequirements({ env });
    assert.equal(before.requirements, null);
    assert.equal(before.restrictedProfile?.active, false);
    await changeRestrictedProfile({ action: "enable" }, { home });
    const during = await loadManagedRequirements({ env });
    assert.deepEqual(during.requirements?.allowedSandboxNetwork, ["off"]);
    assert.equal(during.administrator, null);
    assert.equal(during.restrictedProfile?.active, true);
    // The administrator requires it although the user turned it off.
    await changeRestrictedProfile({ action: "disable" }, { home });
    await writeFile(join(home, "admin.json"), JSON.stringify({ version: 1, restrictedProfile: { required: true } }));
    const required = await loadManagedRequirements({ env: { ...env, ORVLET_MANAGED_REQUIREMENTS_FILE: join(home, "admin.json") } });
    assert.equal(required.restrictedProfile?.requiredByAdministrator, true);
    assert.deepEqual(required.requirements?.allowedPermissionModes, ["build", "edit"]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("`orvlet restricted-profile` turns it on, adds, reviews, prunes and rolls back", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-restricted-cli-"));
  const env = { HOME: home, ORVLET_MANAGED_REQUIREMENTS_FILE: join(home, "absent.json") };
  const run = async (...argv: string[]) => {
    let out = "";
    let err = "";
    const code = await runRestrictedProfileCommand({
      argv,
      env,
      stdout: { write: (chunk: string) => ((out += chunk), true) } as never,
      stderr: { write: (chunk: string) => ((err += chunk), true) } as never,
    });
    return { code, out, err };
  };
  try {
    assert.match((await run("status")).out, /Restricted profile: off/u);
    assert.equal((await run("on")).code, 0);
    assert.equal((await run("allow", "web", "docs.allowed.test")).code, 1, "a reason is required");
    const added = await run("allow", "web", "docs.allowed.test", "--reason", "API docs", "--days", "3");
    assert.equal(added.code, 0, added.err);
    assert.match(added.out, /Elevated risk/u);
    const review = await run("review", "--json");
    const view = JSON.parse(review.out) as { state: { active: boolean; exceptions: Array<{ id: string }> } };
    assert.equal(view.state.active, true);
    assert.equal(view.state.exceptions.length, 1);
    // A stale exception (written by hand) is shown as expired and pruned.
    const file = JSON.parse(await readFile(restrictedProfilePath(home), "utf8")) as RestrictedProfileFile;
    file.exceptions.push(exception("embed", "old.example.com", Date.now() - 10 * DAY, Date.now() - 3 * DAY, "deadbeef"));
    await writeFile(restrictedProfilePath(home), JSON.stringify(file));
    assert.match((await run("review")).out, /rpx-deadbeef {2}embed {2}old\.example\.com {2}EXPIRED, not applied/u);
    assert.equal((await run("prune")).code, 0);
    assert.doesNotMatch((await run("review")).out, /deadbeef/u);
    assert.equal((await run("off")).code, 0);
    assert.match((await run("status")).out, /Restricted profile: off/u);
    assert.equal((await run("rollback")).code, 0);
    assert.match((await run("status")).out, /Restricted profile: on/u, "rollback undoes the last change");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("the profile file and its history are Orvlet private state", async () => {
  assert.equal(isOrvletPrivateStatePath("/Users/x/.orvlet/cli/restricted-profile.json"), true);
  assert.equal(isOrvletPrivateStatePath("/Users/x/.orvlet/cli/restricted-profile.json.history"), true);
  assert.equal(isOrvletPrivateStatePath("/Users/x/.orvlet/cli/web-domains.json"), false);
  const home = await mkdtemp(join(tmpdir(), "orvlet-restricted-"));
  try {
    await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
    const result = applyRestrictedProfileChange({ version: 1, enabled: false, exceptions: [] }, { action: "enable" }, NOW);
    assert.ok(result.ok);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Main's link previews ask the profile before every request: no embed exception, no request", async () => {
  const { createServer } = await import("node:http");
  const { createLinkPreviewFetcher } = await import("../packages/desktop/src/main/linkPreview/linkPreviewFetcher.ts");
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(String(request.url));
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<html><head><title>Preview fixture</title></head></html>");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  try {
    const profile = state({ exceptions: [exception("embed", "images.example.com", Date.now() - DAY, Date.now() + DAY)] });
    const fetcher = createLinkPreviewFetcher({
      getPolicy: () => ({ mode: "all", allowedDomains: [] }) as never,
      resolve: async () => ({ address: "127.0.0.1", family: 4 }),
      isAddressAllowed: (address) => address === "127.0.0.1",
      isEmbedAllowed: async (url) => restrictedProfileEmbedDecision(profile, url.toString()).allowed,
    });
    assert.deepEqual(await fetcher.fetch(`http://tracker.example.net:${port}/page`), { ok: false, reason: "notAllowed" });
    assert.deepEqual(requests, [], "a host without an embed exception is never requested");
    const allowed = await fetcher.fetch(`http://images.example.com:${port}/page`);
    assert.equal(allowed.ok, true, JSON.stringify(allowed));
    assert.deepEqual(requests, ["/page"]);
  } finally {
    server.close();
  }
});
