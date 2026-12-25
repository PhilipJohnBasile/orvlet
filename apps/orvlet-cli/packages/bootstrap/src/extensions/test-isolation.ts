// What an extension sees while the offline test harness runs it (specs/extension-test-harness.md):
// no network, an empty environment, no plugin database, and the file system only inside the
// extension's own folder. This keeps tests offline and away from the user's sessions and files; like
// the extension context itself it is not a sandbox against hostile code.
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionDatabaseApi } from "./plugin-database.js";

export const EXTENSION_TEST_NETWORK_REFUSAL = "Network access is off while extension tests run.";
export const EXTENSION_TEST_DATABASE_REFUSAL = "orvlet.database is not available while extension tests run.";

/** Built-in modules that reach the network, other processes or the debugger. */
const DENIED_BUILTINS = new Set([
  "child_process",
  "cluster",
  "dgram",
  "dns",
  "dns/promises",
  "http",
  "http2",
  "https",
  "inspector",
  "inspector/promises",
  "net",
  "tls",
  "worker_threads",
  "sqlite",
]);
const FILE_SYSTEM_BUILTINS = new Set(["fs", "fs/promises"]);
const TWO_PATH_FUNCTIONS = /^(?:rename|copyFile|link|symlink|cp)(?:Sync)?$/u;

export interface ExtensionTestIsolation {
  readonly env: NodeJS.ProcessEnv;
  readonly networkRefusal: string;
  builtin(specifier: string, load: (specifier: string) => unknown): unknown;
  database(contextPromise: PromiseConstructor): Readonly<ExtensionDatabaseApi>;
}

function bareName(specifier: string): string {
  return specifier.startsWith("node:") ? specifier.slice(5) : specifier;
}

function pathOf(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value instanceof URL) return value.protocol === "file:" ? fileURLToPath(value) : undefined;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  return undefined;
}

function isInsideRoot(path: string, root: string): boolean {
  // The file system resolves a relative path against the process working directory, so does this.
  const absolute = resolve(process.cwd(), path);
  return absolute === root || absolute.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/** A file-system module whose path arguments must stay inside `root`. */
function guardFileSystem(module: object, root: string, name: string): object {
  const wrapped = new Map<PropertyKey, unknown>();
  return new Proxy(module, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as unknown;
      if (key === "promises" && value && typeof value === "object") {
        if (!wrapped.has(key)) wrapped.set(key, guardFileSystem(value, root, `${name}.promises`));
        return wrapped.get(key);
      }
      if (typeof value !== "function") return value;
      if (!wrapped.has(key)) {
        wrapped.set(key, (...args: unknown[]) => {
          // The first argument is a path; the functions that take two paths also check the second.
          for (const argument of args.slice(0, TWO_PATH_FUNCTIONS.test(String(key)) ? 2 : 1)) {
            const path = pathOf(argument);
            if (path !== undefined && !isInsideRoot(path, root)) {
              throw new Error(`${name}.${String(key)}: extension tests can only use files inside the extension folder.`);
            }
          }
          return Reflect.apply(value as (...values: unknown[]) => unknown, target, args);
        });
      }
      return wrapped.get(key);
    },
  });
}

export function createTestIsolation(root: string): ExtensionTestIsolation {
  const folder = resolve(root);
  const env: NodeJS.ProcessEnv = Object.freeze({ ORVLET_EXTENSION_TEST: "1" }) as NodeJS.ProcessEnv;
  return {
    env,
    networkRefusal: EXTENSION_TEST_NETWORK_REFUSAL,
    builtin(specifier, load) {
      const name = bareName(specifier);
      if (DENIED_BUILTINS.has(name)) {
        throw new Error(`require("${specifier}") is not available while extension tests run.`);
      }
      const module = load(specifier);
      if (FILE_SYSTEM_BUILTINS.has(name) && module && typeof module === "object") {
        return guardFileSystem(module, folder, name);
      }
      return module;
    },
    database(contextPromise) {
      const refuse = () => contextPromise.reject(new Error(EXTENSION_TEST_DATABASE_REFUSAL));
      return Object.freeze({ exec: refuse, query: refuse }) as unknown as Readonly<ExtensionDatabaseApi>;
    },
  };
}
