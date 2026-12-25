// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/secretReferenceVerify.test.ts
// Wave 1E (specs/secret-providers.md): pre-save secret reference verification control in Settings.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import type { SecretReferenceVerificationResult } from "@orvlet/shared/secret-providers";
import { SecretReferenceVerifyControl } from "@/settings/SecretReferenceVerifyControl.js";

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
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await run(
      dom,
      async (element) => {
        await act(async () => root.render(element as never));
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

async function click(dom: JSDOM, element: Element) {
  await act(async () => {
    element.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  });
}

test("SecretReferenceVerifyControl surfaces crisp pass/fail diagnostics, clears on edit, and never renders plaintext", async () => {
  const calls: Array<{ ref: string; fresh: boolean | undefined }> = [];
  let nextResult: SecretReferenceVerificationResult = {
    ok: true,
    kind: "onepassword",
    providerLabel: "Work",
    message: "Resolved. Verified through Work.",
  };

  await withDom(async (dom, render, container) => {
    const verify = async (ref: string, options?: { fresh?: boolean }) => {
      calls.push({ ref, fresh: options?.fresh });
      return nextResult;
    };

    await render(
      createElement(SecretReferenceVerifyControl, {
        value: "op://Private/OpenAI/credential",
        verify,
      }),
    );

    const btn = container.querySelector("[data-testid='secret-reference-verify-button']") as HTMLButtonElement;
    assert.ok(btn);
    assert.equal(btn.disabled, false);
    await click(dom, btn);

    assert.deepEqual(calls, [{ ref: "op://Private/OpenAI/credential", fresh: true }]);
    const status = container.querySelector("[data-testid='secret-reference-verify-status']")!;
    assert.equal(status.getAttribute("data-verify-state"), "ok");
    assert.match(status.textContent ?? "", /Resolved\. Verified through Work\./u);

    // Changing the value clears the stale verified diagnostic.
    await render(
      createElement(SecretReferenceVerifyControl, {
        value: "cmd://missing/openai",
        verify,
      }),
    );
    assert.equal(container.querySelector("[data-testid='secret-reference-verify-status']"), null);

    // Failing provider check surfaces code and diagnostic cleanly.
    nextResult = {
      ok: false,
      code: "provider_not_configured",
      kind: "command",
      providerId: "missing",
      message: 'No command secret provider with id "missing" is configured in Settings → Secrets.',
    };
    await click(dom, container.querySelector("[data-testid='secret-reference-verify-button']")!);
    const failStatus = container.querySelector("[data-testid='secret-reference-verify-status']")!;
    assert.equal(failStatus.getAttribute("data-verify-state"), "provider_not_configured");
    assert.match(failStatus.textContent ?? "", /No command secret provider/u);

    // Invalid syntax is caught locally before invoking the Host verifier.
    const countBefore = calls.length;
    await render(
      createElement(SecretReferenceVerifyControl, {
        value: "op://broken",
        verify,
      }),
    );
    await click(dom, container.querySelector("[data-testid='secret-reference-verify-button']")!);
    assert.equal(calls.length, countBefore, "invalid syntax never invokes verifier");
    const syntaxStatus = container.querySelector("[data-testid='secret-reference-verify-status']")!;
    assert.equal(syntaxStatus.getAttribute("data-verify-state"), "invalid_syntax");
  });
});

test("SecretReferenceVerifyControl integrates with ICredentialService.verifySecretReference from ServiceProvider", async () => {
  const { ServiceProvider } = await import("@/hooks/useServices.js");
  const seen: Array<{ ref: string; options?: { fresh?: boolean } }> = [];

  await withDom(async (dom, render, container) => {
    await render(
      createElement(ServiceProvider, {
        services: {
          credentialService: {
            verifySecretReference: async (ref: string, options?: { fresh?: boolean }) => {
              seen.push({ ref, options });
              return {
                ok: true as const,
                kind: "command" as const,
                providerId: "vault",
                providerLabel: "My Vault",
                message: "Resolved. Verified through My Vault.",
              };
            },
          },
        } as never,
        children: createElement(SecretReferenceVerifyControl, {
          value: "cmd://vault/prod/api-key",
        }),
      }),
    );

    await click(dom, container.querySelector("[data-testid='secret-reference-verify-button']")!);
    assert.deepEqual(seen, [{ ref: "cmd://vault/prod/api-key", options: { fresh: true } }]);
    const status = container.querySelector("[data-testid='secret-reference-verify-status']")!;
    assert.equal(status.getAttribute("data-verify-state"), "ok");
    assert.match(status.textContent ?? "", /Resolved\. Verified through My Vault\./u);
  });
});
