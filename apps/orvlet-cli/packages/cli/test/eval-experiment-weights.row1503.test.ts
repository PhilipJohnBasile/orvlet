// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/eval-experiment-weights.row1503.test.ts
// The declared weights file must be the file the local model server reports serving
// (specs/trace-evaluation-experiments.md, "Model weights").
import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { confirmServedWeights } from "../src/eval-experiment-weights.ts";

async function serve(routes: Record<string, unknown>): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer((request, response) => {
    const body = routes[request.url ?? ""];
    if (body === undefined) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return { server, baseUrl: `http://127.0.0.1:${address.port}/v1` };
}

test("the served model file must be the declared weights file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-weights-"));
  const declared = join(dir, "model-a.gguf");
  const other = join(dir, "model-b.gguf");
  await writeFile(declared, "a");
  await writeFile(other, "b");
  await symlink(declared, join(dir, "alias.gguf"));
  const servers: Server[] = [];
  try {
    const same = await serve({ "/props": { model_path: join(dir, "alias.gguf") }, "/v1/models": { data: [{ id: "default_model" }] } });
    servers.push(same.server);
    const confirmed = await confirmServedWeights({ baseUrl: same.baseUrl, weightsFile: declared });
    assert.equal(confirmed.ok, true, JSON.stringify(confirmed));

    // Another GGUF served under the same model id is refused.
    const swapped = await serve({ "/props": { model_path: other }, "/v1/models": { data: [{ id: "default_model" }] } });
    servers.push(swapped.server);
    const refused = await confirmServedWeights({ baseUrl: swapped.baseUrl, weightsFile: declared });
    assert.equal(refused.ok, false);
    assert.match(refused.ok ? "" : refused.reason, /serves .*model-b\.gguf, not/u);

    // The model id itself can be the file path (llama-server without --alias).
    const byId = await serve({ "/v1/models": { data: [{ id: declared }] } });
    servers.push(byId.server);
    assert.equal((await confirmServedWeights({ baseUrl: byId.baseUrl, weightsFile: declared })).ok, true);

    // A server that does not report its file cannot confirm a weights identity.
    const silent = await serve({ "/v1/models": { data: [{ id: "default_model" }] } });
    servers.push(silent.server);
    const unknown = await confirmServedWeights({ baseUrl: silent.baseUrl, weightsFile: declared });
    assert.equal(unknown.ok, false);
    assert.match(unknown.ok ? "" : unknown.reason, /does not report which model file/u);
  } finally {
    for (const server of servers) server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("only a provider on this Mac is asked", async () => {
  let asked = false;
  const result = await confirmServedWeights({
    baseUrl: "https://api.example.com/v1",
    weightsFile: "/tmp/x.gguf",
    fetchImpl: (async () => {
      asked = true;
      throw new Error("must not be called");
    }) as typeof fetch,
  });
  assert.equal(result.ok, false);
  assert.equal(asked, false);
});
