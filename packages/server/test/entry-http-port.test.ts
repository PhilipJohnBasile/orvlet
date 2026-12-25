import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

const entry = new URL("../src/entry-http.ts", import.meta.url).href;

// Exercise the production entry with inert services. Only the zero case opens a local
// socket, so the default-port checks do not depend on what is already using port 3030.
const fixture = `
  import { registerHooks } from "node:module";
  const replacements = new Map([
    ["@orvlet/services/node", "export const createLocalServices = () => ({}), getAppConfigDir = () => '/fixture';"],
    ["./bundledOrvletBuiltinProviderConfig.js", "export const materializeBundledOrvletBuiltinProviderConfig = async () => undefined, readBundledOrvletBuiltinProviderConfig = () => undefined;"],
    ["@orvlet/shared/stdio-stream-guard", "export const guardProcessOutputStreams = () => {};"],
    ["./serverAuthToken.js", "export const takeServerAuthToken = () => undefined, takeServerAuthTokenStdinFlag = () => false, readServerAuthTokenLine = () => Promise.reject();"],
    ["./http.js", \`
      import { createServer } from "node:net";
      export function createHttpServer(_, port, { host }) {
        if (port !== 0) {
          console.log(JSON.stringify({ port, host }));
          return;
        }
        const server = createServer();
        server.listen(port, host, () => {
          console.log(JSON.stringify({ port, host, boundPort: server.address().port }));
          server.close();
        });
      }
    \`],
  ]);
  const entry = ${JSON.stringify(entry)};
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === entry && replacements.has(specifier)) {
        return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(replacements.get(specifier)) };
      }
      return nextResolve(specifier, context);
    },
  });
  await import(entry);
`;

function runEntry(port?: string): { port: number; host: string; boundPort?: number } {
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", fixture], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...(port === undefined ? {} : { PORT: port }) },
    timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("PORT=0 reaches the listener and binds an ephemeral loopback port", () => {
  const result = runEntry("0");
  assert.equal(result.port, 0);
  assert.equal(result.host, "127.0.0.1");
  assert.ok(result.boundPort && result.boundPort >= 1024 && result.boundPort <= 65535);
});

test("missing, blank and nonnumeric PORT use the existing default", () => {
  for (const port of [undefined, "  ", "not-a-port"]) {
    assert.deepEqual(runEntry(port), { port: 3030, host: "127.0.0.1" });
  }
});

test("an explicit fixed port still reaches the listener", () => {
  assert.deepEqual(runEntry(" 4280 "), { port: 4280, host: "127.0.0.1" });
});
