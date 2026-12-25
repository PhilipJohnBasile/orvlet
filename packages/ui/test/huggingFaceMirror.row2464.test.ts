// Settings → Privacy & network: the Hugging Face mirror field (ledger row 2464,
// specs/orvlet-engine.md). The engine accepts HTTPS anywhere and HTTP only on this Mac, and refuses
// credentials, a query or a fragment, so the field reports the same rule before it is saved.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/huggingFaceMirror.row2464.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { validateHuggingFaceMirrorSetting } from "../src/settings/proxyFieldValidation.js";

test("a Hugging Face mirror is an https address, or http on this Mac, with no credentials, query or fragment", () => {
  for (const ok of ["", "https://hf-mirror.example.org", "https://mirror.example.org/hf", "http://127.0.0.1:8080", "http://localhost:9000"]) {
    assert.equal(validateHuggingFaceMirrorSetting(ok), null, ok);
  }
  for (const bad of ["mirror.example.org", "ftp://mirror.example.org", "http://mirror.example.org", "https://user:pass@mirror.example.org", "https://mirror.example.org?token=1", "https://mirror.example.org#x"]) {
    assert.notEqual(validateHuggingFaceMirrorSetting(bad), null, bad);
  }
  assert.match(validateHuggingFaceMirrorSetting("http://mirror.example.org") ?? "", /https:\/\//);
  assert.match(validateHuggingFaceMirrorSetting("https://user:pass@mirror.example.org") ?? "", /user name or password/);
  assert.match(validateHuggingFaceMirrorSetting("https://mirror.example.org?token=1") ?? "", /query or a fragment/);
});
