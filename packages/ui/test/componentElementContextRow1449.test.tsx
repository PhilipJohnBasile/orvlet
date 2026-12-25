import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { transformSync } from "esbuild";
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import type { WebElementContextPayload } from "../src/lib/webElementContext.js";

Object.assign(globalThis, { React });
// Use the renderer's name-free transpilation for serialized guest functions. No app build,
// native browser, model or service implementation is substituted by this loader.
registerHooks({
  load(url, context, nextLoad) {
    const path = new URL(url).pathname;
    if (/\/(webElementPickerScript|webElementComponentContext)\.ts$/u.test(path)) {
      return {
        format: "module",
        shortCircuit: true,
        source: transformSync(readFileSync(new URL(url), "utf8"), {
          loader: "ts",
          format: "esm",
          keepNames: false,
        }).code,
      };
    }
    if (/\.(png|jpe?g|gif|webp|svg|mp3|wav)(\?.*)?$/u.test(url)) {
      return {
        format: "module",
        source: `export default ${JSON.stringify(url)};`,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});
const { buildWebElementPickerScript } = await import("../src/lib/webElementPickerScript.js");
const { readWebElementComponentContext } = await import("../src/lib/webElementComponentContext.js");
const {
  dispatchWebElementContextAddToChat,
  buildPromptWithWebElementContexts,
  parsePromptWebElementContexts,
  MAX_WEB_ELEMENT_CONTEXTS,
} = await import("../src/lib/webElementContext.js");
const { useBrowserPageComments } = await import("../src/browser-use/useBrowserPageComments.js");
const { useWebElementPicker } = await import("../src/hooks/useWebElementPicker.js");
const { useBrowserElementScope } = await import("../src/browser-use/useBrowserElementScope.js");
const { useWebElementContexts } = await import("../src/v4/composer/useWebElementContexts.js");
const { WebElementComponentDetails } =
  await import("../src/v4/composer/WebElementContextAttachmentChip.js");

const metadata = {
  version: 1,
  name: "BuyButton",
  props: {
    variant: "primary",
    disabled: false,
    value: "FORM_SECRET",
    apiKey: "CREDENTIAL_SECRET",
    onClick: "HANDLER_SECRET",
    size: "Bearer BEARER_SECRET",
    color: "blue",
  },
  source: { path: "src/BuyButton.tsx", line: 12, column: 4 },
};
const workspace = { workspacePath: "/synthetic/project", workspaceIdentity: "remote-A" };

async function pickedFixture(t: test.TestContext, html?: string) {
  const guest = new JSDOM(html ?? "<div id='fixture'></div>", {
    url: "http://fixture.test/design",
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  t.after(() => guest.window.close());
  if (!html) {
    const root = createRoot(guest.window.document.getElementById("fixture")!);
    function BuyButton() {
      return (
        <button id="target" data-orvlet-component={JSON.stringify(metadata)}>
          Buy now
        </button>
      );
    }
    await act(async () => root.render(<BuyButton />));
    t.after(async () => act(async () => root.unmount()));
  }
  const result = guest.window.eval(buildWebElementPickerScript());
  const target = guest.window.document.querySelector("#target")!;
  target.dispatchEvent(new guest.window.MouseEvent("mousemove", { bubbles: true }));
  target.dispatchEvent(new guest.window.MouseEvent("click", { bubbles: true }));
  const selected = JSON.parse(JSON.stringify(await result));
  assert.equal(selected.status, "selected");
  assert.equal(guest.window.document.querySelector("[data-orvlet-web-element-picker]"), null);
  return { payload: { ...selected.element, ...workspace } as WebElementContextPayload, selected };
}

async function mount(t: test.TestContext, element: React.ReactNode) {
  const container = testDom.window.document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  const render = async (next: React.ReactNode) => act(async () => root.render(next));
  await render(element);
  return { container, render };
}

test("production picker inspects a real instrumented React element and redacts before unsent preview", async (t) => {
  const f = await pickedFixture(t);
  assert.deepEqual(f.payload.component, {
    version: 1,
    status: "available",
    name: "BuyButton",
    props: { variant: "primary", disabled: false, color: "blue" },
    redactedProps: ["value", "apiKey", "onClick", "size"],
    source: { status: "available", path: "src/BuyButton.tsx", line: 12, column: 4 },
  });
  const preview = await mount(
    t,
    <WebElementComponentDetails context={{ ...f.payload, id: "picked" }} />,
  );
  assert.match(preview.container.textContent!, /Component: BuyButton/u);
  assert.match(preview.container.textContent!, /"variant":"primary"/u);
  assert.match(preview.container.textContent!, /Declared source: src\/BuyButton.tsx:12:4/u);
  const serialized = JSON.stringify(f.payload);
  for (const secret of [
    "FORM_SECRET",
    "CREDENTIAL_SECRET",
    "HANDLER_SECRET",
    "BEARER_SECRET",
    "data-orvlet-component",
  ])
    assert.ok(!serialized.includes(secret), secret);
});

test("ordinary HTML, malformed/oversized metadata and denied source paths are explicit", async (t) => {
  const f = await pickedFixture(
    t,
    "<input id='target' value='FORM_SECRET' data-api-key='CREDENTIAL_SECRET' type='password'>",
  );
  assert.deepEqual(f.payload.component, { version: 1, status: "unavailable" });
  assert.doesNotMatch(JSON.stringify(f.payload), /FORM_SECRET|CREDENTIAL_SECRET/u);
  const preview = await mount(
    t,
    <WebElementComponentDetails context={{ ...f.payload, id: "html" }} />,
  );
  assert.match(
    preview.container.textContent!,
    /Component metadata unavailable · Source unavailable/u,
  );
  for (const raw of ["{bad", " ".repeat(16_001), { ...metadata, version: 2 }])
    assert.equal(readWebElementComponentContext(raw).status, "unavailable");
  for (const path of [
    "/Users/private/Secret.tsx",
    "../Secret.tsx",
    "src/../../Secret.tsx",
    "file:///Secret.tsx",
    "C:\\private\\Secret.tsx",
    ".private/Secret.tsx",
    "src//Secret.tsx",
  ]) {
    const result = readWebElementComponentContext({ ...metadata, source: { path, line: 12 } });
    assert.equal(result.status, "available");
    if (result.status === "available") assert.deepEqual(result.source, { status: "unavailable" });
    assert.ok(!JSON.stringify(result).includes(path), path);
  }
  const area = await pickedFixture(
    t,
    "<div><textarea id='target'>TEXTAREA_SECRET</textarea><input value='CHILD_SECRET'></div>",
  );
  assert.doesNotMatch(JSON.stringify(area.payload), /TEXTAREA_SECRET|CHILD_SECRET/u);
});

test("pending picker results reject document/task/owner changes and returning identities", async (t) => {
  const f = await pickedFixture(t);
  let resolve!: (result: unknown) => void;
  const pending = new Promise<unknown>((done) => {
    resolve = done;
  });
  let current!: ReturnType<typeof useWebElementPicker> & ReturnType<typeof useBrowserElementScope>;
  let contexts!: ReturnType<typeof useWebElementContexts>;
  function Consumer({ scope }: { scope: string }) {
    const lifetime = useBrowserElementScope(scope, true);
    current = {
      ...lifetime,
      ...useWebElementPicker({
        ...workspace,
        captureValidity: lifetime.captureValidity,
        executeJs: async (script) =>
          script.includes("const picker = window.__orvletWebElementPicker")
            ? { status: "cancelled" }
            : pending,
      }),
    };
    contexts = useWebElementContexts({ ...workspace, scopeId: "current-draft" });
    return <textarea readOnly value="Current task draft" />;
  }
  const h = await mount(t, <Consumer scope="remote-A:task-1:document-1" />);
  let run!: Promise<void>;
  await act(async () => {
    run = current.startPicking();
  });
  const old = current.captureValidity();
  await h.render(<Consumer scope="remote-B:task-2:document-2" />);
  await h.render(<Consumer scope="remote-A:task-1:document-1" />);
  assert.equal(old(), false);
  await act(async () => {
    resolve(f.selected);
    await run;
  });
  assert.equal(contexts.contexts.length, 0);
  assert.equal(h.container.querySelector("textarea")?.value, "Current task draft");
  const selected = current.captureValidity();
  current.invalidate();
  assert.equal(selected(), false);
});

test("multiple contexts round-trip metadata once, bound count, and cannot revive renderer liveness", async (t) => {
  const f = await pickedFixture(t);
  const ordinary = await pickedFixture(t, "<h1 id='target'>Title</h1>");
  let current!: ReturnType<typeof useWebElementContexts>;
  function Consumer() {
    current = useWebElementContexts({ ...workspace });
    return null;
  }
  await mount(t, <Consumer />);
  await act(async () => {
    for (let i = 0; i < 40; i++)
      dispatchWebElementContextAddToChat({
        ...f.payload,
        id: `target-${i}`,
        comment: "Make this clearer",
      });
  });
  assert.equal(current.contexts.length, MAX_WEB_ELEMENT_CONTEXTS);
  const prompt = buildPromptWithWebElementContexts("Current draft", [
    { ...f.payload, id: "one", comment: "Make this clearer" },
    { ...ordinary.payload, id: "two" },
  ]);
  assert.equal((prompt.match(/# Web page elements:/gu) ?? []).length, 1);
  const parsed = parsePromptWebElementContexts(prompt, workspace);
  assert.equal(parsed.visibleContent, "Current draft");
  assert.equal(parsed.webElementContexts.length, 2);
  assert.deepEqual(parsed.webElementContexts[0]?.component, f.payload.component);
  assert.deepEqual(parsed.webElementContexts[1]?.component, ordinary.payload.component);
  assert.equal(parsed.webElementContexts[0]?.comment, "Make this clearer");
  assert.equal(parsed.webElementContexts[0]?.isCurrent, undefined);
  assert.equal(
    buildPromptWithWebElementContexts("Current draft", [
      { ...f.payload, id: "stale", isCurrent: () => false },
    ]),
    "Current draft",
  );
});

test("ordinary mounted composer attaches without sending, sends bounded context once, and excludes stale captures", async (t) => {
  const f = await pickedFixture(t);
  const { ConversationComposer } = await import("../src/v4/ConversationComposer.js");
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
  const { TabStoreProvider } = await import("../src/store/TabStoreProvider.js");
  const { TooltipProvider } = await import("../src/components/ui/tooltip.js");
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const services = {
    settingService: { get: async () => ({}), update: async () => ({}) },
    broadcastService: { send: async () => {}, onMessage: () => ({ dispose() {} }) },
    clientConfigService: { getSnapshot: async () => ({ pluginStoreOrder: null }) },
    orvletAgentService: {},
    systemService: {},
    credentialService: {},
  } as unknown as IServiceAccessor;
  const calls: string[] = [];
  const props = {
    snapshot: null,
    sessionId: "task",
    draftMode: true,
    workspacePath: workspace.workspacePath,
    workspaceIdentity: workspace.workspaceIdentity,
    composerDraft: { text: "Make this clearer", updatedAt: 1 },
    updateComposerContent() {},
    replaceComposerDraft() {},
    autoFocusEnabled: false,
    attachmentPut: async () => {
      throw new Error("No upload expected");
    },
    onStop() {},
    onSelectModel() {},
    onSelectThought() {},
    onSwitchMode() {},
    onSendText: async (text: string) => {
      calls.push(text);
      return "blocked" as const;
    },
  };
  const h = await mount(
    t,
    <OrvletIntlProvider>
      <PlatformProvider platform={{} as IPlatformService}>
        <ServiceProvider services={services}>
          <TabStoreProvider>
            <TooltipProvider>
              <ConversationComposer {...props} />
            </TooltipProvider>
          </TabStoreProvider>
        </ServiceProvider>
      </PlatformProvider>
    </OrvletIntlProvider>,
  );
  let valid = true;
  await act(async () =>
    dispatchWebElementContextAddToChat(
      { ...f.payload, comment: "Change the spacing" },
      () => valid,
    ),
  );
  assert.equal(calls.length, 0, "attachment performs no admission or send");
  const send = h.container.querySelector<HTMLButtonElement>("button[type=submit]")!;
  assert.ok(send);
  assert.equal(send.disabled, false);
  await act(async () => {
    send.click();
    await new Promise((done) => setTimeout(done, 25));
  });
  assert.equal(calls.length, 1);
  assert.equal((calls[0]!.match(/# Web page elements:/gu) ?? []).length, 1);
  assert.match(calls[0]!, /BuyButton/u);
  assert.match(calls[0]!, /src\/BuyButton.tsx/u);
  assert.match(calls[0]!, /Change the spacing/u);
  assert.doesNotMatch(calls[0]!, /FORM_SECRET|CREDENTIAL_SECRET|HANDLER_SECRET|BEARER_SECRET/u);
  valid = false;
  await act(async () => {
    send.click();
    await new Promise((done) => setTimeout(done, 25));
  });
  assert.equal(calls.length, 2);
  assert.equal(
    calls[1],
    "Make this clearer",
    "the current draft is preserved and the old capture is omitted at send",
  );
  valid = true;
  await act(async () =>
    dispatchWebElementContextAddToChat({ ...f.payload, id: "await-race" }, () => valid),
  );
  await act(async () => {
    send.click();
    valid = false;
    await new Promise((done) => setTimeout(done, 25));
  });
  assert.equal(calls.length, 2, "navigation racing attachment preparation admits no request");
  assert.match(h.container.textContent!, /Make this clearer/u);
});

test("saved feedback retains component context and refuses a stale capture before attachment", async (t) => {
  const f = await pickedFixture(t);
  let valid = true;
  let current!: ReturnType<typeof useBrowserPageComments>;
  let composer!: ReturnType<typeof useWebElementContexts>;
  function Consumer() {
    current = useBrowserPageComments({
      executeJs: async () => undefined,
      pickElement: async () => ({ payload: f.payload, isCurrent: () => valid }),
      cancelPicking: async () => {},
      pickPurpose: null,
      currentUrl: f.payload.pageUrl,
      isReady: false,
      pageLoadCount: 1,
    });
    composer = useWebElementContexts(workspace);
    return null;
  }
  await mount(t, <Consumer />);
  await act(async () => current.toggleCommenting());
  await act(async () => current.saveDraft("Make this clearer"));
  assert.equal(current.comments.length, 1);
  await act(async () => {
    assert.equal(current.sendComments(), 1);
  });
  assert.equal(composer.contexts.length, 1);
  assert.deepEqual(composer.contexts[0]?.component, f.payload.component);
  assert.equal(composer.contexts[0]?.comment, "Make this clearer");
  await act(async () => current.toggleCommenting());
  await act(async () => current.saveDraft("Old feedback"));
  valid = false;
  await act(async () => {
    assert.equal(current.sendComments(), 0);
  });
  assert.equal(current.comments[0]?.text, "Old feedback", "stale feedback remains editable");
  assert.doesNotMatch(
    buildPromptWithWebElementContexts("Current draft", composer.contexts),
    /BuyButton|Old feedback/u,
  );
});

test("production picker omits executable, hidden and editable secrets from text, accessible name and HTML", async (t) => {
  const f = await pickedFixture(
    t,
    `<main id="fixture"><style>.css-hidden { display: none; }</style><script>window.config={apiKey:'SCRIPT_SECRET'}</script><button id="target" aria-labelledby="label">Visible action<span hidden>HIDDEN_SECRET</span><span style="visibility:hidden">VISIBILITY_SECRET</span><span class="css-hidden">CSS_SECRET</span></button><span id="label">Visible label<script>LABEL_SCRIPT_SECRET</script><span hidden>LABEL_HIDDEN_SECRET</span></span><textarea>TEXTAREA_SECRET</textarea><div contenteditable="true">EDITABLE_SECRET</div><input value="INPUT_SECRET"><template>TEMPLATE_SECRET</template></main>`,
  );
  const output = JSON.stringify(f.payload);
  assert.match(f.payload.text!, /Visible action/u);
  assert.equal(f.payload.accessibleName, "Visible label");
  assert.match(f.payload.nearbyText!, /Visible action/u);
  for (const secret of [
    "SCRIPT_SECRET",
    "HIDDEN_SECRET",
    "VISIBILITY_SECRET",
    "CSS_SECRET",
    "LABEL_SCRIPT_SECRET",
    "LABEL_HIDDEN_SECRET",
    "TEXTAREA_SECRET",
    "EDITABLE_SECRET",
    "INPUT_SECRET",
    "TEMPLATE_SECRET",
  ])
    assert.ok(!output.includes(secret), secret);
  const editor = await pickedFixture(
    t,
    '<div id="target" contenteditable="true">EDITABLE_SECRET</div>',
  );
  assert.doesNotMatch(JSON.stringify(editor.payload), /EDITABLE_SECRET/u);
  const stale = await mount(
    t,
    <WebElementComponentDetails context={{ ...f.payload, id: "stale", isCurrent: () => false }} />,
  );
  assert.match(
    stale.container.textContent!,
    /Selection is stale · Component metadata unavailable · Source unavailable/u,
  );
  assert.doesNotMatch(stale.container.textContent!, /BuyButton/u);
});

test("capacity receipts preserve refused feedback and clear only individually accepted comments", async (t) => {
  const f = await pickedFixture(t);
  let current!: ReturnType<typeof useBrowserPageComments>;
  let composer!: ReturnType<typeof useWebElementContexts>;
  function Consumer() {
    current = useBrowserPageComments({
      executeJs: async () => undefined,
      pickElement: async () => ({ payload: f.payload, isCurrent: () => true }),
      cancelPicking: async () => {},
      pickPurpose: null,
      currentUrl: f.payload.pageUrl,
      isReady: false,
      pageLoadCount: 1,
    });
    composer = useWebElementContexts(workspace);
    return null;
  }
  await mount(t, <Consumer />);
  await act(async () => {
    for (let i = 0; i < MAX_WEB_ELEMENT_CONTEXTS - 1; i++)
      assert.equal(dispatchWebElementContextAddToChat({ ...f.payload, id: `slot-${i}` }), true);
  });
  for (const feedback of ["Accepted feedback", "Refused feedback"]) {
    await act(async () => current.toggleCommenting());
    await act(async () => current.saveDraft(feedback));
  }
  await act(async () => assert.equal(current.sendComments(), 1));
  assert.equal(composer.contexts.length, MAX_WEB_ELEMENT_CONTEXTS);
  assert.deepEqual(
    current.comments.map((comment) => comment.text),
    ["Refused feedback"],
  );
  await act(async () => assert.equal(current.sendComments(), 0));
  assert.equal(current.comments[0]?.text, "Refused feedback");
  await act(async () => composer.removeContext("slot-0"));
  await act(async () => assert.equal(current.sendComments(), 1));
  assert.equal(current.comments.length, 0);
  assert.equal(
    composer.contexts.filter((context) => context.comment === "Refused feedback").length,
    1,
  );
});
