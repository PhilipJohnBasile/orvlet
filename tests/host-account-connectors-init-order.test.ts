// Run with: pnpm exec tsx --test tests/host-account-connectors-init-order.test.ts
// Regression: the Local Host's service initialization (packages/desktop/src/host/index.ts) created
// the account connectors host, then called a disposal helper that also set it to null, and then
// registered `accountConnectorsHost.service`. TypeScript keeps the narrowing across the call, so it
// compiled, but every Local Host start failed with "Cannot read properties of null (reading
// 'service')" and the desktop window never appeared. This checks the source order: nothing called
// between creating the host and registering its service may reset it.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

const source = await readFile(join(import.meta.dirname, "..", "packages", "desktop", "src", "host", "index.ts"), "utf8");

/** The body of the top-level function `name`, or undefined when it is not one. */
function functionBody(name: string): string | undefined {
  const start = source.search(new RegExp(`^(?:async )?function ${name}\\(`, "mu"));
  if (start < 0) return undefined;
  const open = source.indexOf("{", source.indexOf(")", start));
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    else if (source[index] === "}" && --depth === 0) return source.slice(open, index + 1);
  }
  return undefined;
}

/** Whether calling `name` can reset accountConnectorsHost, following top-level helpers it calls. */
function resetsAccountConnectors(name: string, seen = new Set<string>()): boolean {
  if (seen.has(name)) return false;
  seen.add(name);
  const body = functionBody(name);
  if (body === undefined) return false;
  if (/accountConnectorsHost\s*=\s*null/u.test(body)) return true;
  return [...body.matchAll(/\b([A-Za-z_$][\w$]*)\(/gu)].some((match) => resetsAccountConnectors(match[1]!, seen));
}

test("Local Host initialization registers the account connectors host it created", () => {
  const created = source.indexOf("accountConnectorsHost = createAccountConnectorsHost(");
  const registered = source.indexOf("services.register(IAccountConnectorsService, accountConnectorsHost.service)");
  assert.ok(created > 0 && registered > created, "the host is created before its service is registered");
  const between = source.slice(created + "accountConnectorsHost = ".length, registered);
  assert.doesNotMatch(between, /accountConnectorsHost\s*=\s*null/u);
  const offenders = [...new Set([...between.matchAll(/\b([A-Za-z_$][\w$]*)\(/gu)].map((match) => match[1]!))].filter((name) =>
    resetsAccountConnectors(name),
  );
  assert.deepEqual(offenders, [], `called between creating and registering the account connectors host: ${offenders.join(", ")}`);
});

test("Local Host shutdown still disposes the account connectors host", () => {
  const shutdown = functionBody("disposeHostResources");
  assert.ok(shutdown, "disposeHostResources exists");
  const calls = [...shutdown.matchAll(/\b([A-Za-z_$][\w$]*)\(/gu)].map((match) => match[1]!);
  assert.ok(calls.some((name) => resetsAccountConnectors(name)), "shutdown disposes and clears accountConnectorsHost");
});
