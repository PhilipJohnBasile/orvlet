// The bundled `typescript` module, compiled on first use (specs/cli-startup-performance.md).
//
// The compiler (about 9 MB) serves dynamic-workflow analysis, `run_code` transpiling and the routine
// literal classifier only. Bundled as ordinary code, V8 pre-parses all of it on every CLI and agent
// start. Instead, its unchanged CommonJS source travels inside a block comment in the body of one
// function: V8 skips comments without buffering them, so start-up neither pre-parses nor copies it.
// The first property access reads the comment back from that function's source text (or, when the
// source text is not available, from the bundle file on disk), decodes it and compiles it with Node's
// module wrapper and the bundle's own `require`, `__filename` and `__dirname`, exactly as esbuild's
// module wrapper ran it before. TypeScript needs only Node built-ins, which also resolve inside SEA.
// `orvlet.cjs` stays one self-contained file, so the desktop, SEA, remote-host and distribution
// carriers are unchanged.
//
// esbuild removes comments, so the bundle first carries a placeholder string and
// `embedLazyTypeScriptSources` writes the comment into the finished output. The payload has no line
// terminators and only printable ASCII, so source-map lines and V8's one-byte source are unaffected.
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { transform } from "esbuild";

const namespace = "orvlet-lazy-typescript";
const placeholderPrefix = "__ORVLET_EMBEDDED_TYPESCRIPT_SOURCE_";
// Assembled at run time in the bundle so the markers occur in the file only around the payload.
const markerOpen = "ORVLET-EMBEDDED-TYPESCRIPT[";
const markerClose = "]ORVLET-EMBEDDED-TYPESCRIPT";

/**
 * `%`, `*` + `/`, line feeds and every other character outside printable ASCII (and tab) become `%`
 * escapes: `%25`, `*%2F`, `%0A` and `%uXXXX`.
 */
export function encodeEmbeddedSource(source) {
  return source.replace(/%|\*\/|[^\t\x20-\x7e]/g, (match) => {
    if (match === "%") return "%25";
    if (match === "*/") return "*%2F";
    if (match === "\n") return "%0A";
    return `%u${match.charCodeAt(0).toString(16).padStart(4, "0")}`;
  });
}

// The decoder, shared verbatim by the build-time round-trip check and the bundled loader. Every `%`
// of the encoding starts an escape, and no decoded character can form a new escape, so these passes
// equal one left-to-right decode; the plain replacements avoid a 9 MB callback regex on first use.
const decodeSource = `function decodeEmbeddedSource(encoded) {
  let text = encoded.replaceAll("%0A", "\\n");
  if (text.includes("%u")) text = text.replace(/%u([0-9a-f]{4})/g, (_match, code) => String.fromCharCode(Number.parseInt(code, 16)));
  return text.replaceAll("*%2F", "*/").replaceAll("%25", "%");
}`;
export const decodeEmbeddedSource = new Function(`${decodeSource}\nreturn decodeEmbeddedSource;`)();

/** The esbuild plugin plus the sources it embedded, for `embedLazyTypeScriptSources`. */
export function createLazyTypeScriptPlugin({ minify = false } = {}) {
  const sources = new Map();
  const plugin = {
    name: "orvlet-lazy-typescript",
    setup(builder) {
      let compilerPath;
      builder.onResolve({ filter: /^typescript$/ }, async (args) => {
        if (args.pluginData?.orvletLazyTypeScriptResolving) return;
        const resolved = await builder.resolve(args.path, {
          importer: args.importer,
          resolveDir: args.resolveDir,
          kind: args.kind,
          pluginData: { orvletLazyTypeScriptResolving: true },
        });
        if (resolved.errors.length || resolved.external) return resolved;
        // esbuild prints virtual module paths in plain bundles. Check identity before
        // using a portable name, since esbuild coalesces modules before onLoad.
        if (compilerPath && compilerPath !== resolved.path) {
          throw new Error(`The CLI bundle must hold one TypeScript compiler; a second copy resolved at ${resolved.path}.`);
        }
        compilerPath = resolved.path;
        return { path: "typescript.js", namespace };
      });
      builder.onLoad({ filter: /^typescript\.js$/, namespace }, async () => {
        const original = await readFile(compilerPath, "utf8");
        const source = minify
          ? (await transform(original, { format: "cjs", legalComments: "inline", minify: true, platform: "node", target: "node24" })).code
          : original;
        const encoded = encodeEmbeddedSource(source);
        if (decodeEmbeddedSource(encoded) !== source || encoded.includes(markerOpen) || encoded.includes(markerClose)) {
          throw new Error(`Cannot embed ${compilerPath}: its source does not round-trip through the comment encoding.`);
        }
        const placeholder = `${placeholderPrefix}__`;
        sources.set(compilerPath, { placeholder, encoded });
        return {
          contents: createLazyTypeScriptModule(placeholder),
          loader: "js",
          resolveDir: dirname(compilerPath),
          watchFiles: [compilerPath],
        };
      });
    },
  };
  return { plugin, sources };
}

/** Replaces each placeholder string in the built bundle text with its comment-carried source. */
export function embedLazyTypeScriptSources(bundleText, sources) {
  let text = bundleText;
  for (const { placeholder, encoded } of sources.values()) {
    const literal = JSON.stringify(placeholder);
    const at = text.indexOf(literal);
    if (at < 0 || text.indexOf(literal, at + literal.length) >= 0) {
      throw new Error(`The bundle must contain the embedded TypeScript placeholder exactly once: ${placeholder}`);
    }
    text = `${text.slice(0, at)}/*${markerOpen}${encoded}${markerClose}*/""${text.slice(at + literal.length)}`;
  }
  return text;
}

export function createLazyTypeScriptModule(placeholder) {
  return `import { readFileSync } from "node:fs";
import { compileFunction } from "node:vm";
function embeddedTypeScriptSource() {
  return ${JSON.stringify(placeholder)};
}
// Joined at run time (esbuild folds literal concatenation) so only the payload carries the markers.
const markerOpen = ${JSON.stringify([markerOpen.slice(0, 7), markerOpen.slice(7)])}.join("");
const markerClose = ${JSON.stringify([markerClose.slice(0, 7), markerClose.slice(7)])}.join("");
function readPayload(text) {
  const start = text.indexOf(markerOpen);
  const end = start < 0 ? -1 : text.indexOf(markerClose, start);
  if (end < 0) return undefined;
  return decodeEmbeddedSource(text.slice(start + markerOpen.length, end));
}
${decodeSource}
function loadEmbeddedTypeScript() {
  // A bytecode-only load keeps no function source; the bundle file next to it still has the payload.
  const source = readPayload(Function.prototype.toString.call(embeddedTypeScriptSource)) ?? readPayload(readFileSync(__filename, "utf8"));
  if (source === undefined) throw new Error("The bundled TypeScript compiler is missing from this Orvlet build.");
  const module = { exports: {} };
  const load = compileFunction(source, ["exports", "require", "module", "__filename", "__dirname"], { filename: "typescript.js" });
  load.call(module.exports, module.exports, require, module, __filename, __dirname);
  return module.exports;
}
const target = {};
let loaded = false;
function ready() {
  if (!loaded) {
    Object.defineProperties(target, Object.getOwnPropertyDescriptors(loadEmbeddedTypeScript()));
    loaded = true;
  }
  return target;
}
export default new Proxy(target, {
  get: (_target, key, receiver) => Reflect.get(ready(), key, receiver),
  set: (_target, key, value, receiver) => Reflect.set(ready(), key, value, receiver),
  has: (_target, key) => Reflect.has(ready(), key),
  deleteProperty: (_target, key) => Reflect.deleteProperty(ready(), key),
  ownKeys: () => Reflect.ownKeys(ready()),
  getOwnPropertyDescriptor: (_target, key) => Reflect.getOwnPropertyDescriptor(ready(), key),
  defineProperty: (_target, key, descriptor) => Reflect.defineProperty(ready(), key, descriptor),
  preventExtensions: () => Reflect.preventExtensions(ready()),
  isExtensible: () => Reflect.isExtensible(ready()),
});
`;
}
