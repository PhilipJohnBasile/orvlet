// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mcpBridgeSecretRequest.row3127.test.ts
// Row 3127 & Wave 1E (specs/agent-secret-requests.md): the bridge card's form builder and UI.
// Covers single-field masking, multi-field secret:false vs secret:true + Show/Hide eye toggle,
// validated sign-in URL button (openExternal), pasted-value handoff without a redundant card,
// and secret-provider ref answers.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { mcpElicitationFormSchema } from "@orvlet/shared/mcp-elicitation";
import { bridgeSecretForm, McpBridgeSecretRequest } from "@/mcp-bridge/McpBridgeSecretRequest.js";

const DOM_GLOBALS = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "HTMLInputElement",
  "Node",
  "Event",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

async function withDom(
  run: (dom: JSDOM, render: (element: unknown) => Promise<void>, container: HTMLElement) => Promise<void>,
) {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost" });
  const prior = new Map(DOM_GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of DOM_GLOBALS) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
    });
  }
  const { createRoot } = await import("react-dom/client");
  const { OrvletIntlProvider } = await import("@/i18n/IntlProvider.js");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await run(
      dom,
      async (element) => {
        await act(async () => root.render(createElement(OrvletIntlProvider, null, element as never)));
      },
      container,
    );
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [name, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

async function typeInto(dom: JSDOM, input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
}

async function click(dom: JSDOM, element: Element) {
  await act(async () => {
    element.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  });
}

test("bridgeSecretForm is the masked secretRequest card with the reason as its message", () => {
  const expiresAt = 1_800_000_000_000;
  const form = bridgeSecretForm({ label: "Stripe test key", reason: "The deploy script needs it." }, expiresAt);
  // The card itself consumes this shape; a malformed form would render nothing.
  mcpElicitationFormSchema.parse(form);
  assert.equal(form.presentation, "secretRequest");
  assert.equal(form.serverName, "Orvlet");
  assert.equal(form.message, "The deploy script needs it.");
  assert.equal(form.expiresAt, expiresAt);
  assert.equal(form.fields.length, 1);
  const field = form.fields[0]!;
  assert.equal(field.name, "secret_value");
  assert.equal(field.title, "Stripe test key (secret)");
  assert.equal(field.required, true);
  // sensitive is what masks the input (type=password) and shows the warning line.
  assert.equal(field.sensitive, true);
  // The label travels only in the field title; no workspace or value anywhere in the form.
  assert.equal(JSON.stringify(form).includes("/work/app"), false);
});

test("bridgeSecretForm survives the shared bounds (long reason truncates, never throws)", () => {
  const form = bridgeSecretForm({ label: "K".repeat(80), reason: "r".repeat(400) }, 1);
  mcpElicitationFormSchema.parse(form);
  assert.equal(form.fields[0]!.sensitive, true);
  assert.ok(form.message.length <= 400);
});

test("Wave 1E: bridgeSecretForm builds multi-field cards with secret:false/true, placeholders, and validated signInUrl", () => {
  const form = bridgeSecretForm(
    {
      label: "Service account",
      reason: "Log in to run the CLI.",
      delivery: "file",
      url: "https://console.example.test/tokens",
      fields: [
        { name: "email", label: "Email", secret: false, placeholder: "dev@example.test" },
        { name: "password", label: "Password", secret: true, placeholder: "Enter password" },
      ],
    },
    1_900_000_000_000,
  );
  mcpElicitationFormSchema.parse(form);
  assert.equal(form.delivery, "file");
  assert.equal(form.signInUrl, "https://console.example.test/tokens");
  assert.equal(form.fields.length, 2);
  assert.equal(form.fields[0]?.sensitive, undefined, "secret: false is unmasked");
  assert.equal(form.fields[0]?.kind === "text" ? form.fields[0].placeholder : undefined, "dev@example.test");
  assert.equal(form.fields[1]?.sensitive, true, "secret: true is masked");
  assert.equal(form.fields[1]?.kind === "text" ? form.fields[1].placeholder : undefined, "Enter password");

  assert.throws(
    () => bridgeSecretForm({ label: "Bad", reason: "Bad URL", url: "javascript:alert(1)" }, 1),
    /signInUrl/u,
  );
  assert.throws(
    () => bridgeSecretForm({ label: "Bad", reason: "Bad URL", url: "file:///etc/passwd" }, 1),
    /signInUrl/u,
  );
});

test("Wave 1E: McpBridgeSecretRequest renders multi-field eye toggle, opens signInUrl via IPlatformService, and submits fields", async () => {
  const { PlatformProvider } = await import("@/hooks/usePlatform.js");
  const { ServiceProvider } = await import("@/hooks/useServices.js");
  const openedUrls: string[] = [];
  const storeCalls: unknown[] = [];
  const responses: unknown[] = [];

  await withDom(async (dom, render, container) => {
    await render(
      createElement(
        PlatformProvider,
        {
          platform: {
            openExternal: async (url: string) => {
              openedUrls.push(url);
              return { opened: true };
            },
          } as never,
          children: createElement(
            ServiceProvider,
            {
              services: {
                secretRequests: {
                  store: async (params: unknown) => {
                    storeCalls.push(params);
                    return {
                      ok: true,
                      delivery: "file",
                      files: { email: "/tmp/s-email", password: "/tmp/s-password" },
                      expiresAt: 42,
                    };
                  },
                },
              } as never,
              children: createElement(McpBridgeSecretRequest, {
                request: {
                  requestId: "req-multi-1",
                  method: "secrets.request",
                  params: {
                    workspace: "/work/app",
                    label: "Staging login",
                    reason: "Sign in to staging.",
                    delivery: "file",
                    url: "http://127.0.0.1:4000/login",
                    fields: [
                      { name: "email", label: "Email", secret: false },
                      { name: "password", label: "Password", secret: true },
                    ],
                  },
                },
                project: { workspacePath: "/work/app", workspaceIdentity: "ws:app" } as never,
                respond: (outcome) => responses.push(outcome),
              }),
            },
          ),
        },
      ),
    );

    const emailInput = container.querySelector("#mcp-elicitation-mcp-bridge-secret-req-multi-1-email") as HTMLInputElement;
    const passwordInput = container.querySelector("#mcp-elicitation-mcp-bridge-secret-req-multi-1-password") as HTMLInputElement;
    assert.equal(emailInput.type, "text", "secret: false renders visible text input");
    assert.equal(container.querySelector("[data-testid='secret-toggle-email']"), null, "non-secret field has no eye toggle");
    assert.equal(passwordInput.type, "password", "secret: true starts masked");

    // Eye toggle flips password visibility and updates aria-pressed cleanly.
    const eyeToggle = container.querySelector("[data-testid='secret-toggle-password']") as HTMLButtonElement;
    assert.ok(eyeToggle);
    assert.equal(eyeToggle.getAttribute("aria-pressed"), "false");
    await click(dom, eyeToggle);
    assert.equal(passwordInput.type, "text");
    assert.equal(eyeToggle.getAttribute("aria-pressed"), "true");
    await click(dom, eyeToggle);
    assert.equal(passwordInput.type, "password");
    assert.equal(eyeToggle.getAttribute("aria-pressed"), "false");

    // Sign-in URL button opens via IPlatformService.openExternal.
    const signInBtn = container.querySelector("[data-testid='secret-request-signin-url']") as HTMLButtonElement;
    assert.ok(signInBtn);
    assert.match(signInBtn.textContent ?? "", /Open 127\.0\.0\.1:4000/u);
    await click(dom, signInBtn);
    assert.deepEqual(openedUrls, ["http://127.0.0.1:4000/login"]);

    await typeInto(dom, emailInput, "alice@example.test");
    await typeInto(dom, passwordInput, "s3cr3t-pw");
    await click(dom, container.querySelector("[data-testid='mcp-elicitation-submit']")!);

    assert.equal(storeCalls.length, 1);
    assert.deepEqual((storeCalls[0] as { answer: unknown }).answer, {
      kind: "fields",
      values: { email: "alice@example.test", password: "s3cr3t-pw" },
    });
    assert.deepEqual(responses, [
      { ok: true, result: { ok: true, delivery: "file", files: { email: "/tmp/s-email", password: "/tmp/s-password" }, expiresAt: 42 } },
    ]);
  });
});

test("Wave 1E: McpBridgeSecretRequest pasted value handoff skips rendering a card and never leaks value", async () => {
  const { ServiceProvider } = await import("@/hooks/useServices.js");
  const storeCalls: unknown[] = [];
  const responses: unknown[] = [];
  const pasted = "sk-pasted-bridge-secret-xyz";

  await withDom(async (_dom, render, container) => {
    await render(
      createElement(ServiceProvider, {
        services: {
          secretRequests: {
            store: async (params: unknown) => {
              storeCalls.push(params);
              return { ok: true, delivery: "reference", reference: "{{secret:abcdef0123456789}}", expiresAt: 77 };
            },
          },
        } as never,
        children: createElement(McpBridgeSecretRequest, {
          request: {
            requestId: "req-pasted-1",
            method: "secrets.request",
            params: {
              workspace: "/work/app",
              label: "Pasted key",
              reason: "Store pasted secret without a redundant card.",
              delivery: "reference",
              value: pasted,
            },
          },
          project: { workspacePath: "/work/app" } as never,
          respond: (outcome) => responses.push(outcome),
        }),
      }),
    );

    assert.equal(container.querySelector("[data-testid='mcp-elicitation-form']"), null, "no redundant card rendered");
    assert.equal(storeCalls.length, 1);
    assert.deepEqual((storeCalls[0] as { answer: unknown }).answer, { kind: "value", value: pasted });
    assert.equal(responses.length, 1);
    assert.equal(JSON.stringify(responses).includes(pasted), false, "response never echoes value");
  });
});

test("Wave 1E: McpBridgeSecretRequest supports answering a card with a secret-provider reference", async () => {
  const { ServiceProvider } = await import("@/hooks/useServices.js");
  const storeCalls: unknown[] = [];
  const responses: unknown[] = [];

  await withDom(async (dom, render, container) => {
    await render(
      createElement(ServiceProvider, {
        services: {
          secretRequests: {
            store: async (params: unknown) => {
              storeCalls.push(params);
              return { ok: true, delivery: "reference", reference: "{{secret:1111222233334444}}", expiresAt: 99 };
            },
          },
        } as never,
        children: createElement(McpBridgeSecretRequest, {
          request: {
            requestId: "req-ref-1",
            method: "secrets.request",
            params: {
              workspace: "/work/app",
              label: "Stripe key",
              reason: "Run integration tests.",
              delivery: "reference",
            },
          },
          project: { workspacePath: "/work/app" } as never,
          respond: (outcome) => responses.push(outcome),
        }),
      }),
    );

    const refModeBtn = container.querySelector("[data-testid='secret-ref-mode-secret_value']") as HTMLButtonElement;
    assert.ok(refModeBtn);
    await click(dom, refModeBtn);

    const refInput = container.querySelector("[data-testid='secret-ref-input-secret_value']") as HTMLInputElement;
    assert.ok(refInput);
    const submitBtn = container.querySelector("[data-testid='mcp-elicitation-submit']") as HTMLButtonElement;

    await typeInto(dom, refInput, "not-a-ref");
    assert.equal(submitBtn.disabled, true, "invalid reference syntax keeps submit disabled");

    await typeInto(dom, refInput, "op://Private/Stripe/key");
    assert.equal(submitBtn.disabled, false, "valid op:// reference enables submit");
    await click(dom, submitBtn);

    assert.equal(storeCalls.length, 1);
    assert.deepEqual((storeCalls[0] as { answer: unknown }).answer, {
      kind: "reference",
      reference: "op://Private/Stripe/key",
    });
    assert.equal(responses.length, 1);
  });
});
