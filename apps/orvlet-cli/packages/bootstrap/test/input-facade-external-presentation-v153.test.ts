// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/input-facade-external-presentation-v153.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { createInputFacade } from "../src/app/input-facade.ts";

test("submitPrompt preserves the external-content presentation for runtime persistence", async () => {
  const received: Array<{ inputPresentation?: string } | undefined> = [];
  const facade = createInputFacade({
    logger: { warn: () => undefined } as never,
    prepareUserExecutionBoundary: async () => undefined,
    runtime: {
      executeTurn: async (
        _input: string,
        _attachments: unknown,
        options: { inputPresentation?: string },
      ) => {
        received.push(options);
        return {};
      },
    } as never,
    sessionId: "session" as never,
    traceContext: {} as never,
  });

  await facade.submitPrompt(
    { text: "wrapped outside text" },
    { inputPresentation: "external_content" },
  );

  assert.equal(received[0]?.inputPresentation, "external_content");
});
