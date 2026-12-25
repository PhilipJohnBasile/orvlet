import assert from "node:assert/strict";
import test from "node:test";
import { createModelCredentialOutputBoundary } from "../apps/orvlet-cli/packages/adapters/src/model/model-credential-output.ts";
import { shouldDeferSessionTitleForLocalModel } from "../apps/orvlet-cli/packages/core/src/runtime/methods/session-title.ts";

const localModel = { providerId: "ollama-local", localEndpoint: true } as never;
const cloudModel = { providerId: "cloud", localEndpoint: false } as never;

test("a local session model defers the title until the first turn completes", () => {
  assert.equal(shouldDeferSessionTitleForLocalModel({ config: {} } as never, localModel), true);
  assert.equal(shouldDeferSessionTitleForLocalModel({ config: {} } as never, cloudModel), false);
  assert.equal(
    shouldDeferSessionTitleForLocalModel({ config: {} } as never, { providerId: "x" } as never),
    false,
  );
});

test("a title model on the same local provider still defers; one on another provider does not", () => {
  const sameProvider = {
    config: { modelRoleDefaults: { title: { providerId: "ollama-local", modelId: "small" } } },
  } as never;
  assert.equal(shouldDeferSessionTitleForLocalModel(sameProvider, localModel), true);
  const otherProvider = {
    config: { modelRoleDefaults: { title: { providerId: "cloud", modelId: "fast" } } },
  } as never;
  assert.equal(shouldDeferSessionTitleForLocalModel(otherProvider, localModel), false);
  const explicit = {
    config: { titleGeneration: { modelSelection: { providerId: "lan-box", modelId: "m" } } },
  } as never;
  assert.equal(shouldDeferSessionTitleForLocalModel(explicit, localModel), false);
});

test("diagnostic copies of a timed-out request keep the abort reason readable", async () => {
  const boundary = createModelCredentialOutputBoundary((text) =>
    text.replaceAll("secret", "[redacted]"),
  );
  const signal = AbortSignal.timeout(1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const reason = signal.reason as DOMException;
  assert.equal(reason.name, "TimeoutError");
  const copy = boundary.sanitize({ error: reason }).error as DOMException;
  assert.notEqual(copy, reason);
  assert.equal(copy.name, "TimeoutError");
  assert.equal(typeof copy.message, "string");
  assert.ok(copy instanceof DOMException);
  const aborted = boundary.sanitize(new DOMException("secret aborted", "AbortError"));
  assert.equal(aborted.name, "AbortError");
  assert.equal(aborted.message, "[redacted] aborted");
  // Ordinary errors keep their prototype.
  class ProviderError extends Error {}
  const provider = boundary.sanitize(new ProviderError("secret failure"));
  assert.ok(provider instanceof ProviderError);
  assert.equal(provider.message, "[redacted] failure");
});
