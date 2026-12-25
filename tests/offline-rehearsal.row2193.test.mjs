// Row 2193: the offline-rehearsal wrapper's endpoint map, closed port and loud failures.
// Run with: node --test tests/offline-rehearsal.row2193.test.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { connect } from "node:net";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  findClosedLoopbackPort,
  formatEndpointMap,
  rehearsalEndpoints,
} from "../scripts/offline-rehearsal.mjs";

const exec = promisify(execFile);
const WRAPPER = fileURLToPath(new URL("../scripts/offline-rehearsal.mjs", import.meta.url));

test("the endpoint map points hub, providers, ollama and proxies at the closed port", () => {
  const endpoints = rehearsalEndpoints(49999);
  assert.equal(endpoints.HF_ENDPOINT, "http://127.0.0.1:49999");
  assert.equal(endpoints.OPENAI_BASE_URL, "http://127.0.0.1:49999/v1");
  assert.equal(endpoints.ANTHROPIC_BASE_URL, "http://127.0.0.1:49999");
  assert.equal(endpoints.OLLAMA_HOST, "127.0.0.1:49999");
  assert.equal(endpoints.HTTPS_PROXY, "http://127.0.0.1:49999");
  assert.equal(endpoints.NO_PROXY, "127.0.0.1,localhost");
  assert.match(formatEndpointMap(endpoints), /HF_ENDPOINT=http:\/\/127\.0\.0\.1:49999/);
});

test("the chosen port really refuses connections", async () => {
  const port = await findClosedLoopbackPort();
  const refused = await new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", (error) => resolve(error.code === "ECONNREFUSED"));
  });
  assert.equal(refused, true);
});

test("an offline command passes and the map is printed first", async () => {
  const { stdout, stderr } = await exec("/usr/bin/env", [
    "node",
    WRAPPER,
    "--",
    "/bin/sh",
    "-c",
    "echo offline-ok; echo markers=$ORVLET_OFFLINE_REHEARSAL,$HF_ENDPOINT",
  ]);
  assert.match(stdout, /offline-ok/);
  assert.match(stdout, /markers=1,http:\/\/127\.0\.0\.1:\d+/);
  assert.match(stderr, /offline-rehearsal: network endpoints point at closed loopback port \d+/);
});

test("a command that reaches for the hub fails against the named closed port", async () => {
  const reach =
    "fetch(process.env.HF_ENDPOINT + '/api/models/test')" +
    ".then(() => { console.log('REACHED'); process.exit(0); })" +
    ".catch((e) => { console.log('FAILED', e.cause?.code ?? e.message, e.cause?.address ?? '', e.cause?.port ?? ''); process.exit(9); });";
  const error = await exec("/usr/bin/env", ["node", WRAPPER, "--", "node", "-e", reach]).catch(
    (caught) => caught,
  );
  assert.equal(error.code, 9);
  assert.doesNotMatch(error.stdout ?? "", /REACHED/);
  assert.match(error.stdout ?? "", /FAILED ECONNREFUSED 127\.0\.0\.1 \d+/);
  const portInFailure = /FAILED ECONNREFUSED 127\.0\.0\.1 (\d+)/.exec(error.stdout)?.[1];
  assert.match(error.stderr ?? "", new RegExp(`HF_ENDPOINT=http://127\\.0\\.0\\.1:${portInFailure}`));
});

test("genuine loopback traffic is untouched by the rehearsal", async (t) => {
  const server = createServer((_req, res) => res.end("local-ok"));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = server.address().port;
  const read = `fetch('http://127.0.0.1:${port}/').then(r => r.text()).then(t => console.log('GOT', t));`;
  const { stdout } = await exec("/usr/bin/env", ["node", WRAPPER, "--", "node", "-e", read]);
  assert.match(stdout, /GOT local-ok/);
});

test("a child exit code propagates through the wrapper", async () => {
  const error = await exec("/usr/bin/env", ["node", WRAPPER, "--", "/bin/sh", "-c", "exit 5"]).catch(
    (caught) => caught,
  );
  assert.equal(error.code, 5);
});
