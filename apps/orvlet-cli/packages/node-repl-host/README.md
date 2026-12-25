# @orvlet/node-repl-host

The shared host for `node_repl`: the JavaScript execution surface (the `js` tool) and the Browser Use bridge live here.

## Package ownership

The host is shared infrastructure, not owned by the Browser Use plugin. It previously lived inside `browser-use-plugin`; this package establishes separate source ownership for the host.

Registration belongs to CLI bootstrap (`bootstrap/src/app/built-in-node-repl.ts`) and is enabled when Browser Use is enabled.

## Distribution compatibility

The release seed manifest (`OFFICIAL_BROWSER_USE_REQUIRED_SEED_PATHS`) still expects `dist/mcp/server.js` under the plugin distribution paths. Browser Use therefore bundles this package's `src/server.ts`.

Moving the distributed artifacts also requires changing the seed manifest and bootstrap `hostPackage` resolution. It is a separate migration and must preserve plugin discovery and permission boundaries.
