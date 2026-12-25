# CLI start-up performance

The CLI and the desktop/remote agent run from one esbuild bundle, `apps/orvlet-cli/packages/cli/dist/orvlet.cjs`.
Every process pays for V8 compiling that file and for the module-scope work of every module the
invocation evaluates. This specification covers three start-up reductions that change no command
output, protocol, storage or permission behavior.

`orvlet.cjs` remains one self-contained file. The desktop agent staging, the packaged app, SEA builds,
remote-host deployment and the distribution package copy only that file, and none of them changes.

## Fast path in the bundle banner

`src/fast-path.ts` is bundled on its own and placed in the bundle banner, ahead of every bundled module.
It answers, with the same text and exit code as the full command router:

- exactly `orvlet --version` or `orvlet -v`: the CLI version;
- exactly `orvlet --help` or `orvlet -h`: the CLI help (the interface is English only, so locale
  options do not change it);
- `orvlet completion …`: the `specs/cli-shell-completions.md` command, including its usage and errors.

`orvlet --licenses` keeps its existing banner path. Every other invocation, including `--version` or
`--help` combined with any other argument, runs the full CLI unchanged. A fast-path invocation does not
evaluate the runtime, provider, storage, diagnostic-recording, offline-guard or SEA runtime-tool
modules, so it writes no diagnostic or task-event record and extracts no SEA runtime tool.

## TypeScript compiler on first use

The TypeScript compiler (about 9 MB) serves dynamic-workflow analysis, `run_code` transpiling and the
routine literal classifier. The bundle carries its unchanged CommonJS source in a block comment inside
one function (`scripts/lazy-typescript-plugin.mjs`); V8 skips comments without pre-parsing or copying
them. The `typescript` module the bundle imports is a proxy: the first property access reads the
comment back from that function's source text (or from the bundle file on disk when a bytecode-only
load keeps no source text), decodes it and compiles it once with Node's module wrapper and the bundle's
own `require`, `__filename` and `__dirname`. The comment payload is printable ASCII without line
terminators, so the bundle stays a one-byte V8 source and source-map lines are unchanged. The build
fails if a second TypeScript copy resolves or the payload does not round-trip.
The bundler exposes a stable virtual module name in both plain and minified
output. The resolved compiler path stays inside the build for identity checks,
file reads and change tracking. Check both outputs for local compiler paths,
and reject a second compiler before the bundler can merge the two modules.
The workspace barrel rewriter reads only filesystem modules. Exercise the
compiler plugin after that rewriter in the same order as the CLI build.

Code that runs at module load must not read `ts.*` values; constant sets of syntax kinds and compiler
options are built on first use instead.

## Provider JSON Schemas on first use

Built-in tool contracts declare their provider JSON Schemas at module scope. They use
`lazyToolJsonSchema(schema)` (or `lazyJsonSchema(build)` for a schema derived from a projection), which
returns an object that runs the existing `toToolJsonSchema` projection on its first read, key listing,
write or descriptor query and then behaves as the projected plain object: JSON serialization,
spreading, deep equality, freezing and later mutation see the same values, and identity is stable.
The projected values are byte-identical to the eager projection. A projection error surfaces at first
use instead of module load; the built-in catalog regression materializes every exported schema.
`toToolJsonSchema` itself stays eager.

The lazy objects are proxies, which `structuredClone` and worker messages reject. Tool lists therefore
carry the plain object behind each lazy schema (`plainJsonSchema`, the same object the proxy reads
and writes): the tool registry's model contracts and the per-context model-contract projections
(`resolveToolEntryModelContract`, `projectToolModelContract`) unwrap them, so model requests can be
cloned. Code that hands a tool schema to anything that may clone it unwraps it the same way; tool
schemas cross process boundaries as JSON.

## Verification

- `apps/orvlet-cli/packages/cli/test/fast-path.test.ts` compares the fast path with the full router and
  the light completion command, and checks that every other invocation declines it.
- `apps/orvlet-cli/packages/cli/test/lazy-typescript-plugin.test.ts` builds plain and minified bundles,
  checks that the compiler is absent as code, unused until first access, equal to the real module once
  loaded, and loadable when function source text is unavailable.
- `apps/orvlet-cli/packages/contracts/test/zod4-json-schema.test.ts` covers lazy schema semantics.
