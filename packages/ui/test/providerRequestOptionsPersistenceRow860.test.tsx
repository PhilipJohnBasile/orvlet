import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { after, type TestContext } from "node:test";
import { mkdtemp, mkdir, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseProviderConfig, type ProviderApiType, type ProviderRequestOptions } from "@orvlet/provider";
import type { IServiceAccessor } from "@orvlet/services";
import { createProviderRuntime } from "@orvlet/services/node";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { useModelProviders } from "../src/hooks/useModelProviders.js";
import { projectProviderSettingsViewToFormProviders } from "../src/lib/providerSettingsFormProjection.js";
import { ProviderRequestOptionsField } from "../src/settings/model-provider-section/ProviderRequestOptionsField.js";
import { withProviderApiPatch } from "../src/settings/model-provider-section/ProviderAdvancedSection.js";

after(() => testDom.window.close());
// JSDOM has no layout; this enables Radix's keyboard focus without simulating native input.
testDom.window.HTMLElement.prototype.scrollIntoView = () => {};

async function fixture(t: TestContext, apiType: ProviderApiType = "openai-responses", readOnly = false) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-row860-persistence-"));
  const personalFilePath = join(home, "provider-config.json");
  const runtimeOptions = {
    orvletBuiltinFilePath: fileURLToPath(new URL("../../../config/provider/orvlet-builtin.json", import.meta.url)),
    orvletBuiltinActiveFilePath: join(home, "builtin-active.json"),
    personalFilePath, personalPollingIntervalMs: false as const, watch: false,
    discovery: { fetchImpl: (() => { throw new Error("Network access is outside this persistence test."); }) as typeof fetch },
  };
  let runtime = createProviderRuntime(runtimeOptions);
  const container = testDom.window.document.createElement("div");
  let root: Root | null = null;
  let mounted = false;
  t.after(async () => {
    if (mounted && root) await act(async () => root!.unmount());
    runtime.dispose();
    container.remove();
    await rm(home, { recursive: true, force: true });
  });
  await runtime.start();
  const { providerId } = await runtime.providerSettings.createPersonalProvider({
    providerName: "Request options fixture",
    initialConfig: parseProviderConfig({ api: {
      type: apiType, baseUrl: "http://127.0.0.1:1/v1", responseTimeoutMs: 120_000,
      maxParallelRequests: 3, requestOptions: { serviceTier: "default" },
    } }),
  });
  const { providerId: unrelatedId } = await runtime.providerSettings.createPersonalProvider({
    providerName: "Unrelated fixture",
    initialConfig: parseProviderConfig({ api: {
      type: "openai-chat-completions", baseUrl: "http://127.0.0.1:2/v1",
      requestOptions: { verbosity: "medium" },
    } }),
  });
  testDom.window.document.body.appendChild(container);
  root = createRoot(container);
  mounted = true;
  const writes: Promise<unknown>[] = [];
  function Harness() {
    const providers = useModelProviders({ workspacePath: join(home, "workspace") });
    const provider = providers.modelProviders.find((item) => item.providerId === providerId);
    if (!provider) return <p>Loading fixture</p>;
    return <ProviderRequestOptionsField provider={provider} readOnly={readOnly} onSave={(patch) => {
      const write = providers.saveProvider(withProviderApiPatch(provider, patch));
      writes.push(write);
      return write.then(() => {});
    }} />;
  }
  const mount = async () => {
    const services = { providerSettingsService: runtime.providerSettings } as unknown as IServiceAccessor;
    await act(async () => root!.render(<ServiceProvider services={services}><Harness /></ServiceProvider>));
  };
  await mount();
  const formProvider = async (id = providerId) => {
    const view = await runtime.providerSettings.getView();
    const provider = projectProviderSettingsViewToFormProviders(view).find((item) => item.providerId === id);
    assert.ok(provider);
    return provider;
  };
  const trigger = (option: keyof ProviderRequestOptions) => {
    const control = container.querySelector<HTMLButtonElement>(`#provider-request-option-${option}-${providerId}`);
    assert.ok(control, `the ${option} control is mounted`);
    return control;
  };
  return {
    home, personalFilePath, providerId, unrelatedId, writes, trigger, formProvider,
    get text() { return container.textContent ?? ""; },
    async choose(option: keyof ProviderRequestOptions, label: string, expectSuccess = true) {
      const control = trigger(option);
      assert.equal(control.disabled, false);
      const before = writes.length;
      await act(async () => control.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
      const item = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')]
        .find((element) => element.textContent === label);
      assert.ok(item, `the actual Radix menu offers ${label}`);
      await act(async () => item.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
      assert.equal(writes.length, before + 1, "one explicit selection admits one save");
      await act(async () => {
        if (expectSuccess) await writes.at(-1);
        else await assert.rejects(writes.at(-1)!);
      });
    },
    configText: () => readFile(personalFilePath, "utf8"),
    async restart() {
      await act(async () => root!.unmount()); mounted = false;
      runtime.dispose();
      runtime = createProviderRuntime(runtimeOptions);
      await runtime.start();
      root = createRoot(container); mounted = true;
      await mount();
    },
  };
}

test("mounted answer length and reasoning choices persist independently through cold restart", async (t) => {
  const f = await fixture(t);
  const unrelated = await f.formProvider(f.unrelatedId);
  for (const [label, value] of [["Short", "low"], ["Medium", "medium"], ["Long", "high"]] as const) {
    await f.choose("verbosity", label);
    assert.equal((await f.formProvider()).config.api?.requestOptions?.verbosity, value);
    assert.match(f.trigger("verbosity").textContent ?? "", new RegExp(label));
  }
  for (const [label, value] of [["Concise", "concise"], ["Detailed", "detailed"], ["Automatic", "auto"]] as const) {
    await f.choose("reasoningSummary", label);
    assert.deepEqual((await f.formProvider()).config.api?.requestOptions, {
      serviceTier: "default", verbosity: "high", reasoningSummary: value,
    });
  }
  await f.restart();
  const provider = await f.formProvider();
  assert.deepEqual(provider.config.api?.requestOptions, { serviceTier: "default", verbosity: "high", reasoningSummary: "auto" });
  assert.equal(provider.config.api?.responseTimeoutMs, 120_000);
  assert.equal(provider.config.api?.maxParallelRequests, 3);
  assert.deepEqual(await f.formProvider(f.unrelatedId), unrelated);
  assert.match(f.trigger("verbosity").textContent ?? "", /Long/);
  assert.match(f.trigger("reasoningSummary").textContent ?? "", /Automatic/);
});

test("clearing one option preserves the others; clearing the final option persists null", async (t) => {
  const f = await fixture(t);
  await f.choose("verbosity", "Short");
  await f.choose("reasoningSummary", "Detailed");
  await f.choose("verbosity", "Not set");
  assert.deepEqual((await f.formProvider()).config.api?.requestOptions, { serviceTier: "default", reasoningSummary: "detailed" });
  await f.choose("reasoningSummary", "Not set");
  await f.choose("serviceTier", "Not set");
  assert.equal((await f.formProvider()).personalConfig.api?.requestOptions, null);
  await f.restart();
  assert.equal((await f.formProvider()).config.api?.requestOptions, null);
  assert.match(f.trigger("verbosity").textContent ?? "", /Not set/);
  assert.equal(f.writes.length, 5, "cold reads do not issue another save");
});

test("a real filesystem write failure keeps the old settings and allows an explicit retry", async (t) => {
  const f = await fixture(t);
  const original = await f.configText();
  const backup = join(f.home, "before-failed-write.json");
  await rename(f.personalFilePath, backup);
  await mkdir(f.personalFilePath);
  try {
    await f.choose("verbosity", "Long", false);
    assert.equal(await readFile(backup, "utf8"), original);
    assert.match(f.text, /EISDIR|ENOTEMPTY|directory/i);
    assert.match(f.trigger("verbosity").textContent ?? "", /Not set/);
  } finally {
    await rm(f.personalFilePath, { recursive: true, force: true });
    await rename(backup, f.personalFilePath);
  }
  await f.choose("verbosity", "Long");
  assert.equal((await f.formProvider()).config.api?.requestOptions?.verbosity, "high");
  await f.restart();
  assert.equal((await f.formProvider()).config.api?.requestOptions?.verbosity, "high");
});

test("read-only request controls are disabled and never persist a choice", async (t) => {
  const f = await fixture(t, "openai-responses", true);
  const original = await f.configText();
  for (const option of ["serviceTier", "verbosity", "reasoningSummary"] as const) assert.equal(f.trigger(option).disabled, true);
  assert.equal(f.writes.length, 0);
  assert.equal(await f.configText(), original);
});

test("unsupported reasoning-summary settings remain persisted with a visible Not sent explanation", async (t) => {
  const f = await fixture(t, "openai-chat-completions");
  await f.choose("reasoningSummary", "Concise");
  assert.match(f.text, /Not sent: the Chat Completions API has no reasoning summary setting/);
  await f.restart();
  assert.equal((await f.formProvider()).config.api?.requestOptions?.reasoningSummary, "concise");
  assert.match(f.text, /Not sent: the Chat Completions API has no reasoning summary setting/);
});
