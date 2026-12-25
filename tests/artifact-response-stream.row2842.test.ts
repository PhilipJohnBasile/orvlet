import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { canonicalArtifactManifestJson } from "../packages/shared/src/artifacts.js";
import { ArtifactMountStore } from "../packages/desktop/src/main/artifacts/artifactMountStore.js";
import { createArtifactProtocolHandler } from "../packages/desktop/src/main/artifacts/artifactProtocolHandler.js";

const sha = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

for (const memoryOnly of [false, true]) {
  test(`artifact response is bounded and repeatable; HEAD and cancellation preserve mount (memoryOnly=${memoryOnly})`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "orvlet-artifact-stream-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const store = new ArtifactMountStore(root);
    const bytes = new Uint8Array(18 * 1024 * 1024).fill(65);
    const files = [{ path: "payload.txt", data: bytes }];
    const versionHash = sha(canonicalArtifactManifestJson({ entry: "payload.txt", files: files.map((file) => ({ path: file.path, sha256: sha(file.data), size: file.data.byteLength })) }));
    const mounted = await store.mount({ scopeKey: "stream-test", entry: "payload.txt", versionHash, files, memoryOnly });
    // The production handler must not use the old eager payload-reading path, even for GET.
    store.read = async () => { throw new Error("whole-file read is forbidden"); };
    const handler = createArtifactProtocolHandler(store);
    const head = await handler({ url: mounted.url, method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.body, null);
    const aborted = await handler({ url: mounted.url });
    const reader = aborted.body!.getReader();
    assert.ok((await reader.read()).value!.length <= 64 * 1024);
    await reader.cancel();
    const response = await handler({ url: mounted.url });
    const hash = createHash("sha256");
    let total = 0;
    for await (const chunk of response.body!) {
      assert.ok(chunk.byteLength > 0 && chunk.byteLength <= 64 * 1024);
      total += chunk.byteLength;
      hash.update(chunk);
    }
    assert.equal(total, bytes.byteLength);
    assert.equal(hash.digest("hex"), sha(bytes));
    assert.equal(bytes.byteLength, 18 * 1024 * 1024, "backing mount bytes were not detached");
    assert.equal((await handler({ url: mounted.url, method: "HEAD" })).status, 200);
    await store.reset();
    assert.equal((await handler({ url: mounted.url })).status, 404);
  });
}

test("a late read error reaches the consumer while mount failures keep bare 404 semantics", async () => {
  const handler = createArtifactProtocolHandler({
    async openResponse(url, head) {
      if (url === "missing") return null;
      assert.equal(head, false);
      return { filePath: "/not-exposed", mediaType: "text/plain", mode: "artifact", approvedCdnUrls: [], body: new ReadableStream({ pull() { throw new Error("read failed"); } }) };
    },
  });
  assert.equal((await handler({ url: "missing" })).status, 404);
  assert.equal((await handler({ url: "present", method: "POST" })).status, 405);
  const response = await handler({ url: "present" });
  await assert.rejects(response.text(), /read failed/u);
});
