// Row 3241 (specs/bitwarden-vault-row3241.md): Settings → Secrets → Bitwarden vault. A fake Host
// service stands in for the real owner; no real CLI, session or secret is used.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { BitwardenVaultEntryView, BitwardenVaultStatus } from "@orvlet/shared/bitwarden-vault";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { BitwardenVaultSection, TID_SETTINGS_BITWARDEN_VAULT } from "../src/settings/BitwardenVaultSection.js";

const PLACEHOLDER = "{{secret:0123456789abcdef}}";

function fakeVault() {
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const entries: BitwardenVaultEntryView[] = [];
  let status: BitwardenVaultStatus = { available: true, unlocked: false, expiresAt: null, entries: 0, cliPath: "bw", indexReadable: true };
  const service = {
    async getStatus() {
      return { ...status, entries: entries.length };
    },
    async listEntries() {
      return [...entries];
    },
    async unlock(session: string) {
      calls.push({ name: "unlock", args: [session] });
      status = { ...status, unlocked: true, expiresAt: 2_000_000 };
      return { ok: true as const };
    },
    async lock() {
      calls.push({ name: "lock", args: [] });
      status = { ...status, unlocked: false, expiresAt: null };
    },
    async refresh() {
      calls.push({ name: "refresh", args: [] });
    },
    async addEntry(input: { name: string; field: string }) {
      calls.push({ name: "add", args: [input] });
      const entry: BitwardenVaultEntryView = {
        id: "0123456789abcdef",
        name: input.name,
        field: input.field as BitwardenVaultEntryView["field"],
        placeholder: PLACEHOLDER,
      };
      entries.push(entry);
      return { ok: true as const, entry };
    },
    async removeEntry(id: string) {
      calls.push({ name: "remove", args: [id] });
      const index = entries.findIndex((entry) => entry.id === id);
      if (index >= 0) entries.splice(index, 1);
      return { ok: true as const };
    },
    async setCliPath(path: string) {
      calls.push({ name: "cliPath", args: [path] });
      status = { ...status, cliPath: path || "bw" };
      return { ok: true as const };
    },
  };
  return { calls, entries, service };
}

async function render(services: IServiceAccessor) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <ServiceProvider services={services}>
        <BitwardenVaultSection />
      </ServiceProvider>,
    ),
  );
  await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  return { root, container };
}

const byTestId = <T extends Element = HTMLElement>(id: string) =>
  testDom.window.document.querySelector<T & Element>(`[data-testid="${id}"]`);

async function click(id: string) {
  const element = byTestId<HTMLButtonElement>(id);
  assert.ok(element, `${id} exists`);
  await act(async () => {
    element.click();
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

async function type(id: string, value: string) {
  const input = byTestId<HTMLInputElement>(id);
  assert.ok(input, `${id} exists`);
  await act(async () => {
    Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

test("locked, Unlock passes the session once and clears the field, Lock and Refresh call the Host", async () => {
  const fake = fakeVault();
  const services = { bitwardenVaultService: fake.service } as unknown as IServiceAccessor;
  const view = await render(services);
  try {
    assert.ok(byTestId(TID_SETTINGS_BITWARDEN_VAULT));
    assert.match(byTestId("settings-bitwarden-status")?.textContent ?? "", /Locked\. 0 named secrets\./u);
    assert.equal(byTestId("settings-bitwarden-lock"), null);

    await type("settings-bitwarden-session", "fixture-session-value");
    await click("settings-bitwarden-unlock");
    assert.deepEqual(fake.calls[0], { name: "unlock", args: ["fixture-session-value"] });
    assert.equal(byTestId<HTMLInputElement>("settings-bitwarden-session")?.value, "", "the session field is cleared");
    assert.match(byTestId("settings-bitwarden-status")?.textContent ?? "", /Unlocked\./u);
    assert.ok(byTestId("settings-bitwarden-lock"));

    await click("settings-bitwarden-refresh");
    assert.deepEqual(fake.calls.at(-1), { name: "refresh", args: [] });
    await click("settings-bitwarden-lock");
    assert.deepEqual(fake.calls.at(-1), { name: "lock", args: [] });
    assert.match(byTestId("settings-bitwarden-status")?.textContent ?? "", /Locked\./u);
  } finally {
    await act(async () => view.root.unmount());
  }
});

test("Add, copy the placeholder and Remove manage references without showing a value", async () => {
  const fake = fakeVault();
  const copied: string[] = [];
  Object.defineProperty(testDom.window.navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text: string) => void copied.push(text) },
  });
  const services = { bitwardenVaultService: fake.service } as unknown as IServiceAccessor;
  const view = await render(services);
  try {
    assert.match(byTestId("settings-bitwarden-empty")?.textContent ?? "", /values stay in Bitwarden/u);
    await type("settings-bitwarden-name", "OpenAI");
    await click("settings-bitwarden-add");
    assert.deepEqual(fake.calls.at(-1), { name: "add", args: [{ name: "OpenAI", field: "password" }] });
    assert.match(byTestId("settings-bitwarden-status")?.textContent ?? "", /1 named secret\./u);
    assert.equal(byTestId("settings-bitwarden-empty"), null);
    assert.match(byTestId("settings-bitwarden-placeholder")?.textContent ?? "", /\{\{secret:0123456789abcdef\}\}/u);

    await click("settings-bitwarden-copy");
    assert.deepEqual(copied, [PLACEHOLDER]);
    assert.match(byTestId("settings-bitwarden-message")?.textContent ?? "", /Placeholder copied/u);

    await click("settings-bitwarden-remove");
    assert.deepEqual(fake.calls.at(-1), { name: "remove", args: ["0123456789abcdef"] });
    assert.equal(byTestId("settings-bitwarden-empty") === null, false);
  } finally {
    await act(async () => view.root.unmount());
  }
});

test("a custom field is sent as custom:<name> and the CLI path is saved", async () => {
  const fake = fakeVault();
  const services = { bitwardenVaultService: fake.service } as unknown as IServiceAccessor;
  const view = await render(services);
  try {
    await type("settings-bitwarden-name", "Work VPN");
    await act(async () => {
      const trigger = byTestId<HTMLButtonElement>("settings-bitwarden-field")!;
      trigger.focus();
      trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const customOption = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
      /custom/iu.test(el.textContent ?? ""),
    );
    assert.ok(customOption, "missing Custom field option");
    await act(async () => {
      customOption.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await type("settings-bitwarden-custom-field", "Token");
    await click("settings-bitwarden-add");
    assert.deepEqual(fake.calls.at(-1), { name: "add", args: [{ name: "Work VPN", field: "custom:Token" }] });

    await type("settings-bitwarden-cli-path", "/opt/homebrew/bin/bw");
    await click("settings-bitwarden-cli-save");
    assert.deepEqual(fake.calls.at(-1), { name: "cliPath", args: ["/opt/homebrew/bin/bw"] });
    assert.match(byTestId("settings-bitwarden-message")?.textContent ?? "", /CLI path saved/u);
  } finally {
    await act(async () => view.root.unmount());
  }
});

test("a Host without the vault service says so instead of falling back to a generic credential read", async () => {
  const view = await render({} as IServiceAccessor);
  try {
    assert.match(byTestId("settings-bitwarden-unavailable")?.textContent ?? "", /not available/u);
    assert.equal(byTestId("settings-bitwarden-session"), null);
  } finally {
    await act(async () => view.root.unmount());
  }
});

test("an older Host with an unknown service channel is unavailable", async () => {
  const fake = fakeVault();
  fake.service.getStatus = async () => { const error = new Error("No service"); error.name = "Unknown channel"; throw error; };
  const view = await render({ bitwardenVaultService: fake.service } as unknown as IServiceAccessor);
  try {
    assert.equal(Boolean(byTestId("settings-bitwarden-unlock")), false);
    assert.match(view.container.textContent ?? "", /not available|unavailable|newer Host/iu);
  } finally { await act(async () => view.root.unmount()); }
});

test("a session is never sent before the exact Host confirms local availability", async () => {
  const fake = fakeVault();
  let release!: (status: BitwardenVaultStatus) => void;
  fake.service.getStatus = () => new Promise<BitwardenVaultStatus>((resolve) => { release = resolve; });
  const view = await render({ bitwardenVaultService: fake.service } as unknown as IServiceAccessor);
  try {
    await type("settings-bitwarden-session", "fixture-private-session");
    await click("settings-bitwarden-unlock");
    assert.equal(fake.calls.length, 0);
    await act(async () => { release({ available: false, unlocked: false, expiresAt: null, entries: 0, cliPath: "bw", indexReadable: true }); });
    assert.ok(byTestId("settings-bitwarden-unavailable"));
    assert.equal(fake.calls.length, 0);
  } finally { await act(async () => view.root.unmount()); }
});
