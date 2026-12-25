// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/session-grant-carry-row2418.test.ts
// Row 2418 (specs/queue-to-unloaded-thread.md): a task unloaded and resumed in the same process gets its
// in-memory approvals back; they are never persisted and the store is bounded.
import assert from "node:assert/strict";
import test from "node:test";
import { PermissionService, rememberSessionGrants, takeSessionGrants } from "../src/permission/service.ts";

const allow = (toolName: string) => ({ type: "addRules", behavior: "allow", rules: [{ toolName }] }) as never;

test("session rules and browser sites survive export and import into a fresh service", () => {
  const before = new PermissionService();
  before.grantSessionPermission([allow("mcp__srv__tool"), allow("NetworkAccess")]);
  before.grantBrowserSite("https://example.com");
  const after = new PermissionService();
  assert.equal(after.sessionAllowRules("mcp__srv__tool").length, 0, "a fresh service holds nothing");
  after.importSessionGrants(before.exportSessionGrants());
  assert.equal(after.sessionAllowRules("mcp__srv__tool").length, 1);
  assert.equal(after.sessionAllowRules("NetworkAccess").length, 1);
  assert.deepEqual(after.exportSessionGrants().browserSites, ["https://example.com"]);
  after.importSessionGrants(before.exportSessionGrants());
  assert.equal(after.sessionAllowRules("NetworkAccess").length, 1, "importing twice does not duplicate");
});

test("the carry store hands a task's grants back once and ignores empty grants", () => {
  const service = new PermissionService();
  service.grantSessionPermission([allow("WebFetch")]);
  rememberSessionGrants("ses_a", service.exportSessionGrants());
  assert.equal(takeSessionGrants("ses_b"), undefined, "another task gets nothing");
  const taken = takeSessionGrants("ses_a");
  assert.ok(taken);
  assert.equal(takeSessionGrants("ses_a"), undefined, "taken once");
  rememberSessionGrants("ses_empty", new PermissionService().exportSessionGrants());
  assert.equal(takeSessionGrants("ses_empty"), undefined);
});

test("the store keeps at most 64 tasks and drops the oldest", () => {
  const service = new PermissionService();
  service.grantSessionPermission([allow("Read")]);
  const snapshot = service.exportSessionGrants();
  for (let index = 0; index < 70; index += 1) rememberSessionGrants(`bound_${index}`, snapshot);
  assert.equal(takeSessionGrants("bound_0"), undefined);
  assert.equal(takeSessionGrants("bound_5"), undefined);
  assert.ok(takeSessionGrants("bound_69"));
  assert.ok(takeSessionGrants("bound_6"));
});
