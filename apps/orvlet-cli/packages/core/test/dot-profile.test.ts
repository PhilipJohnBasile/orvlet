// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/dot-profile.test.ts
// Dots (specs/dots.md): the `dot` and `dot-research` profiles, their refusals, and the read-only
// gate the research profile relies on, exercised through the real permission service.
import assert from "node:assert/strict";
import test from "node:test";
import type { CollaborationMode } from "@orvlet/contracts";
import { REVIEWER_HIDDEN_TOOL_NAMES } from "@orvlet/shared/agent-profiles";
import { APP_CONTROL_TOOL_NAMES } from "@orvlet/shared";
import type { DotSettings } from "@orvlet/shared/dots";
import {
  DotProfileUnavailableError,
  isDotProfileId,
  resolveDotProfileSnapshot,
} from "../src/agent-profile/dot-profile.ts";
import { applyMainAgentProfileToolLists } from "../src/agent-profile/main-agent-profile.ts";
import { PermissionService } from "../src/permission/service.ts";
import { resolveRuntimePermissionCapability } from "../src/tool/executor/permission-capability.ts";
import { bashToolEntry } from "../src/tool/handlers/bash.ts";
import { filterDisallowedToolNames } from "../src/tool/tool-visibility.ts";

function dot(overrides: Partial<DotSettings> = {}): DotSettings {
  return {
    version: 1,
    enabled: true,
    name: "Juniper",
    about: "Short sentences. British spelling.",
    goals: [{ id: "g1", text: "Ship the 2.0 release" }],
    preferences: [{ id: "p1", text: "Cite file paths with line numbers", createdAt: 1 }],
    paused: false,
    research: { enabled: true, intervalHours: 24, allowWeb: false, automationId: "a1" },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

const ok = (settings: DotSettings | null) => ({ ok: true as const, settings });

test("dot ids are recognized and nothing else", () => {
  assert.equal(isDotProfileId("dot"), true);
  assert.equal(isDotProfileId("dot-research"), true);
  assert.equal(isDotProfileId("reviewer"), false);
  assert.equal(isDotProfileId("custom:dot"), false);
});

test("the dot profile carries name, goals, standards and learned preferences; it restricts nothing", () => {
  const snapshot = resolveDotProfileSnapshot("dot", ok(dot()));
  assert.equal(snapshot.id, "dot");
  assert.equal(snapshot.name, "Juniper");
  assert.equal(snapshot.readOnly, false);
  assert.deepEqual(snapshot.toolDisallowlist, []);
  assert.equal(snapshot.mcpServers, undefined);
  assert.match(snapshot.instructions, /You are Juniper/);
  assert.match(snapshot.instructions, /- Ship the 2\.0 release/);
  assert.match(snapshot.instructions, /British spelling/);
  assert.match(snapshot.instructions, /- Cite file paths with line numbers/);
});

test("a missing, unreadable or switched-off dot refuses both profiles", () => {
  for (const id of ["dot", "dot-research"]) {
    assert.throws(() => resolveDotProfileSnapshot(id, ok(null)), /Your bot is not set up/);
    assert.throws(
      () => resolveDotProfileSnapshot(id, { ok: false, error: "bad json" }),
      /Your bot's settings could not be read\./,
    );
    assert.throws(
      () => resolveDotProfileSnapshot(id, ok(dot({ enabled: false }))),
      (error: unknown) => error instanceof DotProfileUnavailableError && /turned off/.test(error.message),
    );
  }
});

test("research is refused while the dot is paused or research is off; the dot profile is not", () => {
  assert.throws(() => resolveDotProfileSnapshot("dot-research", ok(dot({ paused: true }))), /Your bot is paused\./);
  assert.throws(
    () =>
      resolveDotProfileSnapshot(
        "dot-research",
        ok(dot({ research: { enabled: false, intervalHours: 24, allowWeb: false } })),
      ),
    /Proactive research is turned off\./,
  );
  assert.equal(resolveDotProfileSnapshot("dot", ok(dot({ paused: true }))).id, "dot");
});

test("the research profile is read-only, hides write, message, browser and computer tools and every user MCP server", () => {
  const snapshot = resolveDotProfileSnapshot("dot-research", ok(dot()));
  assert.equal(snapshot.readOnly, true);
  assert.deepEqual(snapshot.mcpServers, []);
  for (const tool of [
    ...REVIEWER_HIDDEN_TOOL_NAMES,
    "AskUserQuestion",
    "SendMessage",
    "TeamChannel",
    "TerminalStart",
    "mcp__node_repl__js",
    "MemoryRetain",
    "WebFetch",
    "WebSearch",
    "RunCode",
    "RunRoutine",
    "app_change_setting",
    "app_create_task",
    "UserTerminalRead",
    "ChronicleSearch",
  ]) {
    assert.ok(snapshot.toolDisallowlist.includes(tool), tool);
  }
  // The runtime's visibility filter drops them; read tools stay offered.
  const lists = applyMainAgentProfileToolLists({}, snapshot);
  assert.deepEqual(
    filterDisallowedToolNames(["Read", "Grep", "Glob", "Bash", "Edit", "Write", "SendMessage", "WebFetch", "js"], lists.toolDisallowlist),
    ["Read", "Grep", "Glob", "Bash"],
  );
  assert.match(snapshot.instructions, /Only read-only tools are available/);
});

test("research is offered no app-control tool; personal data brings back only the three read tools", () => {
  // A real Full-profile research run (2026-10-06) was still offered the worker, task-message and
  // feedback-report tools added after the hand-written list; the list now follows the registry.
  const appControl = Object.values(APP_CONTROL_TOOL_NAMES);
  assert.ok(appControl.includes("app_start_worker") && appControl.includes("app_message_task"));
  const snapshot = resolveDotProfileSnapshot("dot-research", ok(dot()));
  for (const tool of appControl) assert.ok(snapshot.toolDisallowlist.includes(tool), tool);
  const lists = applyMainAgentProfileToolLists({}, snapshot);
  assert.deepEqual(filterDisallowedToolNames(["Read", ...appControl], lists.toolDisallowlist), ["Read"]);
  const personal = resolveDotProfileSnapshot(
    "dot-research",
    ok(dot({ research: { enabled: true, intervalHours: 24, allowWeb: false, allowPersonalData: true } })),
  );
  assert.deepEqual(
    appControl.filter((tool) => !personal.toolDisallowlist.includes(tool)).sort(),
    ["app_get_settings", "app_list_tasks", "app_storage_usage"],
  );
});

test("allowing web research offers the web tools and nothing else", () => {
  const snapshot = resolveDotProfileSnapshot(
    "dot-research",
    ok(dot({ research: { enabled: true, intervalHours: 6, allowWeb: true } })),
  );
  assert.equal(snapshot.toolDisallowlist.includes("WebFetch"), false);
  assert.equal(snapshot.toolDisallowlist.includes("WebSearch"), false);
  assert.equal(snapshot.toolDisallowlist.includes("Edit"), true);
  assert.equal(snapshot.readOnly, true);
});

function decideBash(command: string, mode: CollaborationMode, readOnlyProfileName?: string) {
  const input = { command };
  const capability = resolveRuntimePermissionCapability(bashToolEntry, input, {
    workspaceRoot: "/work",
    workingDirectory: "/work",
  });
  return new PermissionService().checkPermission(
    { toolName: "Bash", input, riskLevel: "high", mode, ...(readOnlyProfileName ? { readOnlyProfileName } : {}) },
    capability,
    null,
  );
}

test("under the research profile the runtime denies writes in every mode, including Full access", () => {
  const snapshot = resolveDotProfileSnapshot("dot-research", ok(dot()));
  // The session mode port reports the profile name only when the snapshot is read-only.
  const readOnlyName = snapshot.readOnly ? snapshot.name : undefined;
  assert.equal(readOnlyName, "Juniper research");
  for (const mode of ["build", "edit", "yolo"] as const) {
    const bash = decideBash("git push origin main", mode, readOnlyName);
    assert.equal(bash.decision, "deny", mode);
    assert.equal(bash.ruleId, "profile.readOnly");
    const write = new PermissionService().checkPermission(
      { toolName: "Write", input: { file_path: "/work/a", content: "x" }, riskLevel: "medium", mode, readOnlyProfileName: readOnlyName },
      { readOnly: false, destructive: false, needsApproval: true, sideEffectScope: "workspace" },
      null,
    );
    assert.equal(write.decision, "deny", mode);
    // An MCP tool that does not declare itself read-only (for example a "send" tool) is denied too.
    const mcpSend = new PermissionService().checkPermission(
      { toolName: "mcp__mail__send", input: {}, riskLevel: "medium", mode, readOnlyProfileName: readOnlyName },
      { readOnly: false, destructive: false, needsApproval: true, sideEffectScope: "network" },
      null,
    );
    assert.equal(mcpSend.decision, "deny", mode);
  }
  // Read-only commands still pass the normal checks.
  assert.equal(decideBash("cat package.json", "build", readOnlyName).decision, "allow");
});

test("the largest valid dot keeps every part: safety guidance first, research notice, goals, newest preferences", () => {
  // The reviewer's probe (trunc.ts) used 4,000 characters of standards and eight 480-character
  // goals; the schema now caps those inputs so the whole text fits without cutting anything.
  const long = "x".repeat(240);
  const big = dot({
    about: "A".repeat(2000),
    goals: Array.from({ length: 8 }, (_, i) => ({ id: `g${i}`, text: `goal ${i} ${long}` })),
    preferences: [
      ...Array.from({ length: 10 }, (_, i) => ({ id: `old${i}`, text: `old preference ${i} ${"y".repeat(300)}`, createdAt: i + 1 })),
      { id: "new", text: "NEWEST FEEDBACK: never use jargon", createdAt: 100 },
    ],
  });
  for (const id of ["dot", "dot-research"]) {
    const snapshot = resolveDotProfileSnapshot(id, ok(big));
    const text = snapshot.instructions;
    assert.ok(text.length <= 8000, `${id}: ${text.length}`);
    assert.ok(text.startsWith("Ask before anything that affects the user's accounts"), id);
    assert.ok(text.includes("Never handle passwords yourself"), id);
    assert.ok(text.includes("NEWEST FEEDBACK: never use jargon"), id);
    assert.ok(text.includes("goal 7 "), id);
    assert.ok(text.includes("A".repeat(2000)), id);
    assert.match(text, /\d+ older preferences are not used\./);
    if (id === "dot-research") {
      assert.ok(text.indexOf("proactive research in the background") < text.indexOf("You are Juniper"));
    }
  }
});

test("instructions over the cap are refused, never cut", () => {
  // Only a hand-edited file could exceed the schema; it is refused instead of truncated.
  const oversized = dot({ about: "A".repeat(9000) });
  assert.throws(() => resolveDotProfileSnapshot("dot", ok(oversized)), /instructions are too long/);
});

test("research hides the emulator, personal data and built-in browser/Apple servers unless allowed; no extensions", () => {
  const snapshot = resolveDotProfileSnapshot("dot-research", ok(dot()));
  for (const tool of ["AndroidEmulator", "SearchSessions", "ReadSessionContext", "app_list_tasks", "app_get_settings", "app_storage_usage"]) {
    assert.ok(snapshot.toolDisallowlist.includes(tool), tool);
  }
  assert.deepEqual(snapshot.hiddenBuiltInMcpServers, ["node_repl", "apple_data"]);
  assert.equal(snapshot.extensionTools, false);
  const allowed = resolveDotProfileSnapshot(
    "dot-research",
    ok(dot({ research: { enabled: true, intervalHours: 24, allowWeb: false, allowPersonalData: true } })),
  );
  assert.equal(allowed.toolDisallowlist.includes("SearchSessions"), false);
  assert.deepEqual(allowed.hiddenBuiltInMcpServers, ["node_repl"]);
  assert.equal(allowed.toolDisallowlist.includes("AndroidEmulator"), true);
  // The dot's own profile hides nothing.
  const own = resolveDotProfileSnapshot("dot", ok(dot()));
  assert.equal(own.hiddenBuiltInMcpServers, undefined);
  assert.equal(own.extensionTools, undefined);
});
