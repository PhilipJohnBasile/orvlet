# Wave 4 Electron fixture fixes (rows 1247, 1577, 1578)

Fixture-only repairs. No product behavior changes unless the row-1577 diagnosis
proves a product offering bug; it did not (below).

## Row 1247 — stale selector

`tests/fixtures/collab-multi-guest-real-app.mjs` asserted the removed
"Let <guest> send prompts" switch (`aria-checked`). Row 1477 replaced it with
a per-guest role group in `packages/ui/src/collab/CollabDialog.tsx`
(`role="group"`, `aria-label="Role of <name>"`, `data-testid="collab-guest-role"`,
buttons `data-testid="collab-role-<role>"` with `aria-pressed`).
The fixture asserts the role equivalent instead: a fresh guest is not a
contributor (`collab-role-contributor` has `aria-pressed="false"` inside the
guest row named "Role of Bob"). Exact pressed role is recorded, not assumed.

## Row 1577 — ExportGoogleWorkspace not offered

Diagnosis (executed + code-inspected):

- The fixture's scripted model is served from `http://127.0.0.1:<port>/v1`.
- `resolvePromptProfile` (`packages/provider/src/config/prompt-profile.ts`)
  auto-selects the Compact prompt profile for local-network endpoints.
- `specs/google-docs-slides-export.md` Availability: ExportGoogleWorkspace is
  offered in the Full tool profile only, not Compact/Minimal. It is therefore
  absent from `COMPACT_PROFILE_TOOL_NAMES` by design.
- So the tool was correctly absent from the step's offered set and
  the not-offered rejection fired; no approval panel could mount. This is a
  fixture configuration bug, not a product wiring bug: registration and the
  Host port are present (`runtime-tools.ts`, `workspace-model-runtime.ts`).

Fix: the fixture declares its loopback model as a Full-profile model with a
context window large enough for Full to fit
(`modelProperties: { promptProfile: "full", contextWindow: 200000 }` via
`createAcpHome`), the same pattern other full-profile fixtures use. The
fixture also records the offered tool names of every model request in its
report (`offeredTools`) so a future not-offered failure is diagnosable from
the report alone. The pre-connection phase keeps its meaning under Full:
`resolveInput` refuses with no approval when the Host port reports no
connection, before `prepareApproval`.

Three further latent fixture bugs surfaced once the panel could mount (none
had ever been reached): the deny phase asserted zero non-auth Google
requests, but sign-in itself makes one identity read
(`GET /drive/v3/about`), so the fixture now compares against the count taken
before the denied send; `newTask()` clicked a nonexistent
`new-task-button` test id and silently stayed in the same task, so it now
uses the project's own "New task" action (a new session, hence a new derived
request id, which is what the second-copy phase measures); and the
`permission-panel` locator was bound to the pre-restart page, so it is now
resolved per call.

## Row 1578 — readability measurement

`readability()` in `editor-workspace-layout-real-app.row1578-helpers.mjs`
sampled the theme by walking ancestors for an opaque background. The app's
surfaces are translucent `color-mix` layers over an intentionally transparent
body (Electron vibrancy; `packages/ui/src/styles.css`), so the walk fell
through to `rgba(0,0,0,0)`, reported as black. Light failed and dark passed
vacuously.

Fix: the theme ("body") sample is the resolved themed surface token
`--color-background`, measured through a temporary probe element styled with
that token (computed background of the probe). A transparent/unparseable
sample returns `null` and the fixture asserts a sample exists, so neither
theme can pass vacuously. The Code-button and editor samples keep the
ancestor walk; their fall-through now also returns the themed surface probe
instead of black.

The `-remote` companion fixture
(`editor-workspace-layout-real-app.row1578-remote.mjs`) remains absent; its
exact scope is recorded in `/tmp/wave4-fixturefixes.json`. Authoring it is
out of scope for this repair.
