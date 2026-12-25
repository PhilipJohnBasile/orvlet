import assert from "node:assert/strict";
import test from "node:test";
import {
  accountsAfterAdd,
  accountsAfterRemove,
  accountsAfterRename,
  accountsAfterUse,
  createProviderAccountId,
  parseAccountHeaderLines,
  withProviderAccountsPatch,
} from "../src/settings/model-provider-section/ProviderAccountsSection.js";

// specs/provider-account-switcher.md: what the Accounts group sends to the repository.
test("the first addition names the current account and activates the new one", () => {
  const id = createProviderAccountId();
  assert.match(id, /^a-[0-9a-f]{12}$/u);
  const accounts = accountsAfterAdd(null, { name: " Work ", currentName: "Personal", newId: "a-000000000002", currentId: "a-000000000001" });
  assert.deepEqual(accounts, {
    activeId: "a-000000000002",
    entries: [
      { id: "a-000000000001", name: "Personal" },
      { id: "a-000000000002", name: "Work" },
    ],
  });
  const defaultName = accountsAfterAdd(undefined, { name: "Work", newId: "a-000000000002" });
  assert.equal(defaultName.entries[0]!.name, "Default");
  const third = accountsAfterAdd(accounts, { name: "Client", newId: "a-000000000003" });
  assert.deepEqual(third.entries.map((entry) => entry.id), ["a-000000000001", "a-000000000002", "a-000000000003"]);
  assert.equal(third.activeId, "a-000000000003");
});

test("use, rename and remove change only the metadata the repository reconciles", () => {
  const accounts = {
    activeId: "a-000000000002",
    entries: [
      { id: "a-000000000001", name: "Personal", credentialRef: "provider:11111111-1111-4111-8111-111111111111" },
      { id: "a-000000000002", name: "Work" },
    ],
  };
  assert.equal(accountsAfterUse(accounts, "a-000000000001").activeId, "a-000000000001");
  assert.equal(accountsAfterRename(accounts, "a-000000000001", " Home ").entries[0]!.name, "Home");
  assert.deepEqual(accountsAfterRemove(accounts, "a-000000000001").entries.map((entry) => entry.id), ["a-000000000002"]);
  assert.throws(() => accountsAfterRemove(accounts, "a-000000000002"), /active account cannot be removed/u);
});

test("header lines parse to a map and malformed lines are refused", () => {
  assert.deepEqual(parseAccountHeaderLines(""), { ok: true, headers: {} });
  assert.deepEqual(parseAccountHeaderLines("OpenAI-Organization: org-1\n\nOpenAI-Project:  proj_2 "), {
    ok: true,
    headers: { "OpenAI-Organization": "org-1", "OpenAI-Project": "proj_2" },
  });
  assert.equal(parseAccountHeaderLines("no colon").ok, false);
  assert.equal(parseAccountHeaderLines("Bad Name: x").ok, false);
  assert.equal(parseAccountHeaderLines("X-Empty:").ok, false);
  const twice = parseAccountHeaderLines("X-A: 1\nx-a: 2");
  assert.equal(twice.ok, false);
  assert.match(twice.ok ? "" : twice.error, /listed twice/u);
});

test("an add patch reaches both the effective view and the saved overlay", () => {
  const provider = {
    providerId: "p",
    config: { access: { type: "api-key" as const, credentialRef: "provider:11111111-1111-4111-8111-111111111111" }, api: { type: "openai-chat-completions" as const } },
    personalConfig: { access: { type: "api-key" as const }, api: {} },
  } as never;
  const accounts = { activeId: "a-000000000002", entries: [{ id: "a-000000000001", name: "A" }, { id: "a-000000000002", name: "B" }] };
  const next = withProviderAccountsPatch(provider, { access: { accounts, apiKey: "k" }, api: { headers: { "X-A": "1" } } }) as unknown as {
    config: { access: { accounts: unknown; apiKey: string; credentialRef: string }; api: { headers: unknown; type: string } };
    personalConfig: { access: { accounts: unknown; apiKey: string }; api: { headers: unknown } };
  };
  assert.deepEqual(next.personalConfig.access.accounts, accounts);
  assert.equal(next.personalConfig.access.apiKey, "k");
  assert.deepEqual(next.personalConfig.api.headers, { "X-A": "1" });
  assert.equal(next.config.access.credentialRef, "provider:11111111-1111-4111-8111-111111111111");
  assert.equal(next.config.api.type, "openai-chat-completions");
});
