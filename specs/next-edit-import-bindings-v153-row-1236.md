# Next-edit suggestions through import bindings

This addendum closes a coverage gap in `specs/next-edit-suggestions.md`: dependent uses that reach
an exported definition through a named alias, a module namespace, or a Python import alias must be
available to next-edit navigation.

## Ownership and event order

- The code-map parser extracts static import bindings while it builds the existing project index.
- The code-map index stores those bindings beside each resolved import. Its extractor version changes
  when the stored extraction shape changes, so an older index is rebuilt by the next explicit build.
- `ICodeMapService.nextEditLocations` remains the single query owner. It uses the built index and
  reads candidate files through the existing secret-file, size and project-boundary checks. A query
  does not parse, refresh or embed the index.
- The file editor remains the owner of the workspace-scoped pending location list and its stale-save
  counter. CodeMirror continues to own Tab priority and file navigation.

## Binding behavior

For a changed exported top-level definition, the service correlates the definition with current
indexed import bindings:

- A named import such as `import { fetchUser as loadUser } from "./api.js"` maps the exported name
  `fetchUser` to the local name `loadUser`. A rename identifies the binding that must change; a
  signature change identifies the local-name references that may need call-site edits.
- CommonJS `require` bindings map `const api = require("./api")` member access and destructured
  bindings such as `const { fetchUser: loadUser } = require("./api")` to the same local references.
- A namespace import such as `import * as api from "./api.js"` maps member access or a member value
  such as `api.fetchUser()` and `const callback = api.fetchUser` to the exported definition. Python
  `import api as api_alias` follows the same rule for attribute access.
- A default import such as `import loadUser from "./api.js"` maps call sites to the local name. A
  pure rename of the default-exported function does not require changing that binding.
- Python `from .api import fetch_user as load_user` maps the imported name to its local spelling.
- Unaliased references and methods retain the existing code-map matching behavior.

The result stays bounded by the existing symbol, per-file, and total-location limits. Current source
lines are re-read for navigation locations. If the import relationship cannot be identified or a
file is unavailable under code-map read rules, that relationship yields no suggestion. The service
does not guess another module or follow imports outside the indexed project.

## Migration and verification

Existing code-map schema fields remain readable. The changed extractor version prevents reusing
indexes that predate import-binding extraction; users must use the existing **Build code map** action
to refresh a prior index. No project source, remote session, or user setting is migrated.

Focused service fixtures cover named aliases, namespace aliases, Python aliases, current line
numbers, and the unchanged security and workspace boundaries. Source fixtures establish that the
host can extract and persist these bindings; they do not qualify a fresh Electron application run.

## Re-exports (barrel files)

A rename or signature change in a module is often also visible through a barrel file
(`export { fetchUser } from "./api.js"`, `export { fetchUser as getUser } from "./api.js"`,
`export * from "./api.js"`). The code-map parser stores a re-export as an import binding of kind
`reexport` on the barrel's entry for that module: `importedName` is the name in the source module
(`*` for `export *`) and `localName` is the name the barrel exports. Only `export ... from` forms
with a string source are stored; local `export { x }` lists are not re-exports. The extractor
version is 3, so the next explicit **Build code map** records them.

`nextEditLocations` follows re-exports from the edited module for at most three hops, never revisiting a
file. The surface of the changed symbol in a barrel is the exported name (the same name for
`export *`, the alias for `export { a as b }`).

- The barrel's own export line is a next-edit location for the original name (it must change on a
  rename), unless it is `export *` (nothing to edit there).
- Files that import the surface name from the barrel through named, default, namespace or
  CommonJS bindings are located with the same rules as direct importers, using the surface name.
- A barrel that exports a different name through `as` makes importers of the alias, not the
  original name, the dependents; a rename of the original name still lists the barrel line.
- A location whose line uses the symbol under another name (the barrel's alias, or a local
  `import { a as b }`) carries that name as `usageName`, so the editor's refresh of pending
  locations (specs/next-edit-suggestions.md, "Keeping locations current") keeps it when its file
  opens or is saved.
- Nothing is parsed or refreshed at query time; an index built before version 3 simply has no
  re-export bindings and behaves as before.

Real-application acceptance and arbitrary semantic prediction (types, dynamic dispatch, language-server
references) remain outside this operation.
