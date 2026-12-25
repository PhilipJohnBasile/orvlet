import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { createFileService, createProviderRuntime } from "@orvlet/services/node";
import type { IPlatformService } from "@orvlet/shared";
import { PROVIDER_MODEL_METADATA_FILE_MAX_BYTES, type ProviderCatalogRecord } from "@orvlet/provider";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import {
  ProviderCatalogFileDialog,
  filterProviderCatalogRecords,
  providerCatalogCreateInput,
} from "../src/settings/model-provider-section/ProviderCatalogFileDialog.js";
import { testDom } from "./domGlobals.js";

// specs/custom-model-catalog.md, "Add a provider from a catalog file": the rendered dialog lists a
// chosen models.dev file and adds one record through the real provider service. The file is chosen
// through IPlatformService.selectFile and read through the real Local Host file service in ranges;
// the dialog has no HTML file input (row 159 verifier defect).

const catalog = {
  compat: {
    id: "compat",
    name: "Compat Cloud",
    npm: "@ai-sdk/openai-compatible",
    api: "https://compat.invalid/v1",
    env: ["COMPAT_API_KEY"],
    models: {
      "chat-large": { id: "chat-large", limit: { context: 131_072, output: 8_192 }, cost: { input: 2, output: 8 } },
      "chat-old": { id: "chat-old", status: "deprecated" },
      "image-gen": { id: "image-gen", modalities: { input: ["text"], output: ["image"] } },
    },
  },
  messages: {
    id: "messages",
    name: "Messages Gateway",
    npm: "@ai-sdk/anthropic",
    api: "https://messages.invalid/v1",
    models: { m1: { id: "m1" } },
  },
  broken: { id: "broken", name: "Broken", models: { b: { id: "b", limit: { output: -2 } } } },
};

const doc = () => testDom.window.document;
const byTestId = <T extends Element = HTMLElement>(id: string) => doc().querySelector<T>(`[data-testid="${id}"]`);
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

/** The native chooser answers with the queued paths in order (null = the user cancelled). */
function createHarness(dir: string) {
  const fileService = createFileService();
  const reads: { path: string; offset: number; length: number }[] = [];
  const stats: string[] = [];
  const readFileRange = fileService.readFileRange.bind(fileService);
  const stat = fileService.stat.bind(fileService);
  // Counting only: every byte and every check comes from the public Local Host file service.
  const countingFileService = new Proxy(fileService, {
    get(target, property, receiver) {
      if (property === "readFileRange") {
        return async (params: Parameters<typeof readFileRange>[0]) => {
          reads.push({ ...params });
          return readFileRange(params);
        };
      }
      if (property === "stat") {
        return async (params: Parameters<typeof stat>[0]) => {
          stats.push(params.path);
          return stat(params);
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });
  const answers: (string | null)[] = [];
  let chooserCalls = 0;
  const platform = {
    selectFile: async () => {
      chooserCalls += 1;
      return answers.shift() ?? null;
    },
  } as unknown as IPlatformService;
  const services = { fileService: countingFileService } as unknown as IServiceAccessor;
  let written = 0;
  return {
    reads,
    stats,
    platform,
    services,
    chooserCalls: () => chooserCalls,
    async file(contents: string, name = `catalog-${(written += 1)}.json`) {
      const path = join(dir, name);
      await writeFile(path, contents);
      return path;
    },
    async choose(answer: string | null) {
      answers.push(answer);
      const button = byTestId<HTMLButtonElement>("provider-catalog-file-choose");
      assert.ok(button, "the Choose catalog file button is rendered");
      await act(async () => button.click());
      for (let attempt = 0; attempt < 100; attempt += 1) {
        await settle();
        if (!byTestId<HTMLButtonElement>("provider-catalog-file-choose")?.disabled) break;
      }
    },
  };
}

test("filter matches every query word against name and ID", () => {
  const records = [
    { providerId: "openrouter", providerName: "OpenRouter" },
    { providerId: "lmstudio", providerName: "LMStudio" },
  ] as unknown as ProviderCatalogRecord[];
  assert.deepEqual(filterProviderCatalogRecords(records, "open").map((r) => r.providerId), ["openrouter"]);
  assert.deepEqual(filterProviderCatalogRecords(records, "LM studio").map((r) => r.providerId), ["lmstudio"]);
  assert.equal(filterProviderCatalogRecords(records, "  ").length, 2);
});

test("the dialog lists a chosen catalog file and adds one record as a provider", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row159-catalog-ui-"));
  const personalFilePath = join(dir, "provider_config.json");
  const runtime = createProviderRuntime({
    orvletBuiltinFilePath: fileURLToPath(new URL("../../../config/provider/orvlet-builtin.json", import.meta.url)),
    orvletBuiltinActiveFilePath: join(dir, "builtin-active.json"),
    personalFilePath,
    personalPollingIntervalMs: false,
    watch: false,
  });
  const container = doc().createElement("div");
  doc().body.appendChild(container);
  const root: Root = createRoot(container);
  const added: string[] = [];
  let open = true;
  const harness = createHarness(dir);
  const render = async () =>
    act(async () =>
      root.render(
        <ServiceProvider services={harness.services}>
          <PlatformProvider platform={harness.platform}>
        <ProviderCatalogFileDialog
          open={open}
          onOpenChange={(next) => {
            open = next;
          }}
          onAdd={async (record) => {
            const created = await runtime.providerSettings.createPersonalProvider(providerCatalogCreateInput(record, "en-US"));
            added.push(created.providerId);
          }}
        />
          </PlatformProvider>
        </ServiceProvider>,
      ),
    );
  try {
    await runtime.start();
    await render();
    assert.equal(byTestId<HTMLButtonElement>("provider-catalog-file-add")?.disabled, true, "nothing to add before a file");

    assert.equal(doc().querySelector('input[type="file"]'), null, "no HTML file input: the native chooser is used");

    await harness.choose(await harness.file("{ not json"));
    assert.match(doc().querySelector('[role="alert"]')?.textContent ?? "", /not valid JSON/u);

    const catalogPath = await harness.file(JSON.stringify(catalog), "models.json");
    await harness.choose(catalogPath);
    assert.equal(harness.chooserCalls(), 2, "each choice opened the native chooser once");
    assert.ok(harness.stats.includes(catalogPath) && harness.reads.some((read) => read.path === catalogPath),
      "the chosen path is read through the Local Host file service");
    assert.match(doc().querySelector('[data-testid="provider-catalog-file-dialog"]')?.textContent ?? "", /models\.json/u);
    assert.match(byTestId("provider-catalog-file-summary")?.textContent ?? "", /3 providers in this file \(1 unavailable\)/u);
    const records = () => [...doc().querySelectorAll<HTMLButtonElement>('[data-testid="provider-catalog-file-record"]')];
    assert.deepEqual(records().map((button) => button.dataset.providerId), ["compat", "messages", "broken"]);
    assert.match(records()[2]?.textContent ?? "", /Unavailable: Model b: .*output limit/u);

    // Search narrows the list.
    const search = byTestId<HTMLInputElement>("provider-catalog-file-search");
    assert.ok(search);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(search, "gateway");
      search.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    assert.deepEqual(records().map((button) => button.dataset.providerId), ["messages"]);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(search, "");
      search.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });

    // An unavailable record cannot be added.
    await act(async () => records()[2]!.click());
    assert.equal(byTestId<HTMLButtonElement>("provider-catalog-file-add")?.disabled, true);

    await act(async () => records()[0]!.click());
    const preview = byTestId("provider-catalog-file-preview")?.textContent ?? "";
    assert.match(preview, /Endpoint: https:\/\/compat\.invalid\/v1/u);
    assert.match(preview, /API format: OpenAI Chat Completions/u);
    assert.match(preview, /1 model added and enabled; 1 with .*1 deprecated model skipped.*1 image, audio or embedding model skipped/u);
    assert.doesNotMatch(preview, /COMPAT_API_KEY/u);

    await act(async () => byTestId<HTMLButtonElement>("provider-catalog-file-add")!.click());
    for (let attempt = 0; attempt < 50 && added.length === 0; attempt += 1) await settle();
    assert.equal(added.length, 1);
    assert.equal(open, false, "the dialog closes after adding");
    const view = await runtime.providerSettings.getView();
    const provider = view.providers.find((item) => item.providerId === added[0]);
    assert.equal(provider?.providerName, "Compat Cloud");
    assert.equal(provider?.effectiveConfig.api?.type, "openai-chat-completions");
    assert.equal(provider?.effectiveConfig.api?.baseUrl, "https://compat.invalid/v1");
    assert.deepEqual(provider?.models.map((model) => model.modelId), ["chat-large"]);
    assert.equal(provider?.models[0]?.effectiveConfig.properties?.contextWindow, 131_072);
    assert.doesNotMatch(await readFile(personalFilePath, "utf8"), /COMPAT_API_KEY/u);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    runtime.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a cancelled choice keeps the listed file, an oversized file is refused before any byte is read, and a multi-range file is decoded whole", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row159-catalog-chooser-"));
  const container = doc().createElement("div");
  doc().body.appendChild(container);
  const root: Root = createRoot(container);
  const harness = createHarness(dir);
  const summary = () => byTestId("provider-catalog-file-summary")?.textContent ?? "";
  const alert = () => doc().querySelector('[role="alert"]')?.textContent ?? "";
  try {
    await act(async () =>
      root.render(
        <ServiceProvider services={harness.services}>
          <PlatformProvider platform={harness.platform}>
            <ProviderCatalogFileDialog open onOpenChange={() => undefined} onAdd={async () => undefined} />
          </PlatformProvider>
        </ServiceProvider>,
      ),
    );

    // Cancel before any file: nothing is read and no error is shown.
    await harness.choose(null);
    assert.equal(harness.chooserCalls(), 1);
    assert.equal(harness.stats.length + harness.reads.length, 0, "a cancelled chooser reads nothing");
    assert.equal(summary(), "");
    assert.equal(alert(), "");

    // A file whose third provider name starts exactly one byte before the 1 MiB range boundary, so
    // the ranged read splits its first (3-byte) character across two reads.
    const head = '{"pad":{"id":"pad","name":"Pad","models":{"m":{"id":"m","name":"';
    const middle = '"}}},"zz":{"id":"zz","name":"';
    const boundary = 1024 * 1024;
    const padBytes = boundary - 1 - Buffer.byteLength(head) - Buffer.byteLength(middle);
    const text = `${head}${"a".repeat(padBytes)}${middle}☁ Cloud","models":{"z":{"id":"z"}}}}`;
    assert.equal(Buffer.byteLength(text.slice(0, text.indexOf("☁"))), boundary - 1);
    const bigPath = await harness.file(text, "big.json");
    await harness.choose(bigPath);
    const bigReads = harness.reads.filter((read) => read.path === bigPath);
    assert.ok(bigReads.length >= 2, `read in ranges (${bigReads.length})`);
    assert.match(summary(), /^2 providers in this file/u);
    const zz = doc().querySelector('[data-testid="provider-catalog-file-record"][data-provider-id="zz"]');
    assert.match(zz?.textContent ?? "", /☁ Cloud/u, "the character split across ranges is decoded once, intact");

    // Cancelling "Choose another file" keeps the listed file.
    await harness.choose(null);
    assert.match(summary(), /^2 providers in this file/u);
    assert.equal(alert(), "");

    // A file over the limit is refused from its size alone: no range of it is ever read.
    const hugePath = join(dir, "huge.json");
    await writeFile(hugePath, "");
    await truncate(hugePath, PROVIDER_MODEL_METADATA_FILE_MAX_BYTES + 1);
    await harness.choose(hugePath);
    assert.match(alert(), /larger than 16 MiB/u);
    assert.equal(harness.reads.filter((read) => read.path === hugePath).length, 0, "no byte of the oversized file was read");
    assert.equal(summary(), "", "a refused file clears the listing");
    assert.equal(harness.chooserCalls(), 4);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    await rm(dir, { recursive: true, force: true });
  }
});
