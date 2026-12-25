// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mcpElicitationUrl.test.ts
// specs/mcp-elicitation.md: a URL elicitation opens only after explicit user consent, and the URL
// sent to the platform is exactly the HTTPS address displayed in the interaction.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import type { IPlatformService } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.tsx";
import type {
  McpElicitationUrlAnswer,
  McpElicitationUrlPayload,
} from "../src/mcpElicitation/McpElicitationUrl.tsx";

const DOM_GLOBALS = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "Node",
  "Event",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;
const REQUEST: McpElicitationUrlPayload = {
  serverName: "accounts",
  message: "Continue by authorizing the account. <script>not markup</script>",
  url: "https://login.example.test/oauth/authorize?code=one-time",
};

async function withDom(
  openExternal: (url: string) => unknown,
  run: (
    dom: JSDOM,
    container: HTMLElement,
    render: (
      request: McpElicitationUrlPayload | undefined,
      onRespond: (answer: McpElicitationUrlAnswer) => void,
    ) => Promise<void>,
  ) => Promise<void>,
) {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost" });
  const prior = new Map(
    DOM_GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  );
  for (const name of DOM_GLOBALS) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value:
        name === "IS_REACT_ACT_ENVIRONMENT"
          ? true
          : (dom.window as unknown as Record<string, unknown>)[name],
    });
  }
  const { createRoot } = await import("react-dom/client");
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.tsx");
  const { McpElicitationUrl } = await import("../src/mcpElicitation/McpElicitationUrl.tsx");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const platform = { openExternal } as unknown as IPlatformService;
  try {
    await run(dom, container, async (request, onRespond) => {
      await act(async () =>
        root.render(
          createElement(
            PlatformProvider,
            { platform },
            createElement(
              OrvletIntlProvider,
              null,
              createElement(McpElicitationUrl, { request, onRespond }),
            ),
          ),
        ),
      );
    });
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [name, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

function button(container: HTMLElement, testId: string): HTMLButtonElement {
  const element = container.querySelector(`[data-testid='${testId}']`) as HTMLButtonElement | null;
  assert.ok(element, testId);
  return element;
}

async function click(dom: JSDOM, element: HTMLElement) {
  await act(async () =>
    element.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })),
  );
}

test("shows server content as plain text and opens exactly the displayed URL only after the click", async () => {
  const opened: string[] = [];
  const answers: McpElicitationUrlAnswer[] = [];
  let acknowledgeOpen: ((result: { opened: boolean }) => void) | undefined;
  const openResult = new Promise<{ opened: boolean }>((resolve) => {
    acknowledgeOpen = resolve;
  });
  await withDom(
    (url) => {
      opened.push(url);
      return openResult;
    },
    async (dom, container, render) => {
      await render(REQUEST, (answer) => answers.push(answer));
      assert.deepEqual(opened, [], "mounting does not open the server URL");
      assert.equal(container.querySelector("a"), null, "server content does not create a link");
      assert.match(
        container.querySelector("[data-testid='mcp-elicitation-url-message']")?.textContent ?? "",
        /<script>not markup<\/script>/u,
      );
      assert.equal(
        container.querySelector("[data-testid='mcp-elicitation-url-host']")?.textContent,
        "login.example.test",
      );
      const shownUrl = container.querySelector(
        "[data-testid='mcp-elicitation-url-address']",
      )?.textContent;
      assert.equal(shownUrl, REQUEST.url);
      await click(dom, button(container, "mcp-elicitation-url-open"));
      assert.deepEqual(opened, [shownUrl]);
      assert.deepEqual(answers, [], "accept waits for Main's successful acknowledgement");
      assert.ok(button(container, "mcp-elicitation-url-open").disabled);
      assert.ok(acknowledgeOpen);
      await act(async () => acknowledgeOpen?.({ opened: true }));
      assert.deepEqual(answers, [{ action: "accept" }], "URL-mode accept carries no content");
    },
  );
});

test("decline, cancel, and Escape never invoke the platform opener", async () => {
  for (const response of ["decline", "cancel", "escape"] as const) {
    const opened: string[] = [];
    const answers: McpElicitationUrlAnswer[] = [];
    await withDom(
      (url) => opened.push(url),
      async (dom, container, render) => {
        await render(REQUEST, (answer) => answers.push(answer));
        if (response === "escape") {
          await act(async () =>
            container
              .querySelector("[data-testid='mcp-elicitation-url']")!
              .dispatchEvent(
                new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
              ),
          );
        } else {
          await click(dom, button(container, `mcp-elicitation-url-${response}`));
        }
        assert.deepEqual(opened, []);
        assert.deepEqual(answers, [{ action: response === "escape" ? "cancel" : response }]);
      },
    );
  }
});

test("invalid and expired requests cannot be opened", async () => {
  const opened: string[] = [];
  await withDom(
    (url) => opened.push(url),
    async (_dom, container, render) => {
      await render({ ...REQUEST, url: "javascript:alert(1)" }, () =>
        assert.fail("invalid URL cannot be answered"),
      );
      assert.ok(button(container, "mcp-elicitation-url-open").disabled);
      assert.ok(container.querySelector("[data-testid='mcp-elicitation-url-invalid']"));
    },
  );
  await withDom(
    (url) => opened.push(url),
    async (_dom, container, render) => {
      await render({ ...REQUEST, expiresAt: Date.now() - 1 }, () =>
        assert.fail("expired URL cannot be answered"),
      );
      assert.ok(button(container, "mcp-elicitation-url-open").disabled);
    },
  );
  assert.deepEqual(opened, []);
});

test("the countdown of a URL request names the link request, not a form", async () => {
  await withDom(
    () => ({ opened: true }),
    async (_dom, container, render) => {
      await render({ ...REQUEST, expiresAt: Date.now() + 30_000 }, () => undefined);
      const text =
        container.querySelector("[data-testid='mcp-elicitation-url-time-left']")?.textContent ?? "";
      assert.match(text, /after that the link request is cancelled/u);
      assert.doesNotMatch(text, /form/u);
    },
  );
});

test("a mounted interaction without a request shows no URL and cannot open one", async () => {
  const opened: string[] = [];
  await withDom(
    (url) => opened.push(url),
    async (dom, container, render) => {
      await render(undefined, () => assert.fail("a missing request cannot be answered"));
      assert.ok(container.querySelector("[data-testid='mcp-elicitation-url-invalid']"));
      assert.equal(container.querySelector("[data-testid='mcp-elicitation-url-address']"), null);
      const openButton = button(container, "mcp-elicitation-url-open");
      assert.ok(openButton.disabled);
      await click(dom, openButton);
      assert.deepEqual(opened, []);
    },
  );
});

test("opener failure leaves the request unanswered", async () => {
  const answers: McpElicitationUrlAnswer[] = [];
  await withDom(
    () => {
      throw new Error("system browser is unavailable");
    },
    async (dom, container, render) => {
      await render(REQUEST, (answer) => answers.push(answer));
      await click(dom, button(container, "mcp-elicitation-url-open"));
      assert.deepEqual(answers, []);
      assert.ok(container.querySelector("[data-testid='mcp-elicitation-url-open-error']"));
    },
  );
});

test("Main declining to open the URL never accepts the request", async () => {
  const answers: McpElicitationUrlAnswer[] = [];
  await withDom(
    async () => ({ opened: false, error: "open failed" }),
    async (dom, container, render) => {
      await render(REQUEST, (answer) => answers.push(answer));
      await click(dom, button(container, "mcp-elicitation-url-open"));
      await act(async () => Promise.resolve());
      assert.deepEqual(answers, []);
      assert.ok(container.querySelector("[data-testid='mcp-elicitation-url-open-error']"));
    },
  );
});

test("an asynchronous Main IPC rejection never accepts the URL request", async () => {
  const answers: McpElicitationUrlAnswer[] = [];
  let rejectOpen: ((reason: Error) => void) | undefined;
  const openResult = new Promise<{ opened: boolean }>((_resolve, reject) => {
    rejectOpen = reject;
  });
  await withDom(
    () => openResult,
    async (dom, container, render) => {
      await render(REQUEST, (answer) => answers.push(answer));
      await click(dom, button(container, "mcp-elicitation-url-open"));
      assert.deepEqual(answers, []);
      assert.ok(button(container, "mcp-elicitation-url-open").disabled);
      assert.ok(rejectOpen);
      await act(async () => {
        rejectOpen?.(new Error("asynchronous IPC failure"));
        await openResult.catch(() => undefined);
      });
      assert.deepEqual(answers, []);
      assert.ok(container.querySelector("[data-testid='mcp-elicitation-url-open-error']"));
      assert.equal(button(container, "mcp-elicitation-url-open").disabled, false);
    },
  );
});

test("ACP URL Dismiss and Escape send no answers or opens; cold recovery gates consent", async () => {
  const opened: string[] = [];
  await withDom((url) => { opened.push(url); return { opened: true }; }, async (dom, container, render) => {
    const answers: unknown[] = [];
    await render({ ...REQUEST, source: "agent" }, (answer) => answers.push(answer));
    await act(async () => button(container, "mcp-elicitation-url-cancel").click());
    assert.deepEqual(answers, []);
    await act(async () => button(container, "acp-elicitation-reopen").click());
    await act(async () => container.querySelector("[data-testid='mcp-elicitation-url']")!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await act(async () => button(container, "acp-elicitation-reopen").click());
    assert.deepEqual(answers, []);
    await render({ ...REQUEST, source: "agent", recovery: "awaiting-reissue" }, (answer) => answers.push(answer));
    assert.match(container.querySelector("[role='status']")!.textContent!, /must reissue/u);
    assert.equal(button(container, "mcp-elicitation-url-open").disabled, true);
    assert.equal(button(container, "mcp-elicitation-url-decline").disabled, true);
    await act(async () => button(container, "mcp-elicitation-url-open").click());
    assert.deepEqual(answers, []);
    assert.deepEqual(opened, []);
  });
});
