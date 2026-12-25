# Office task-pane add-in (row 761)

## Scope and owner

This adds an actual Office.js task pane for Word, Excel, and PowerPoint alongside the existing
**Open in Word/Excel/PowerPoint** file handoff. Main owns the add-in's local HTTPS listener and
installation files. Office owns the open document and its current selection. The add-in reads or
replaces that selection only after the user presses the corresponding button. It never reads a
whole document in the background.

## Install and network boundary

- **Install:** only an explicit action in Orvlet copies the add-in-only XML manifest to the current
  user's Office `wef` folder for each installed host. The manifest is removable from those same
  folders. Orvlet does not submit the add-in to an Office catalog or Microsoft Marketplace.
- **Local host:** when a supported manifest is present, Main serves the packaged pane files from
  HTTPS on `localhost` at the fixed add-in port. The listener binds to loopback only, uses no
  remote route, and stops with Main. There is no listener before the user installs the add-in.
  A port conflict fails with an actionable message; the host does not scan for an alternate port,
  which would invalidate the already-installed manifest.
- **Certificate:** Main creates a per-user self-signed localhost certificate only on install and
  saves it with restrictive file permissions under Orvlet's user data. The user must explicitly
  trust this certificate in macOS Keychain before Office will load the pane. Orvlet never changes
  Keychain trust or installs an administrator loopback exemption. The setup UI identifies the
  certificate file and the manual trust step.
- **Office.js:** Microsoft requires the Office.js library from its CDN, so opening the pane needs an
  internet connection to Microsoft's published Office.js URL. This request originates from Office
  when the user opens the add-in. Orvlet makes no Office/CDN request at startup and has no fallback
  or retry loop. Local model/provider requests continue through Orvlet's normal task runtime.
- **HTTP API:** only `/api/workspaces` and `/api/ask` are served. Main checks the loopback Host and
  the exact add-in Origin, bounds and validates every request, and never logs request bodies. The
  workspace list preserves each exact `workspaceIdentity?.trim() || workspacePath` key; matching
  file paths never merge remote workspaces.

## Document workflow

1. The pane loads Office.js and identifies Word, Excel, or PowerPoint.
2. A user presses **Read selection**. The add-in uses Office's common selection API and places the
   returned text in an editable field. No document data leaves Office before the explicit Ask click.
3. The user chooses an already-open Orvlet workspace, writes a request, and presses **Ask Orvlet**.
   Main passes the selection and request to the existing shortcut Ask handler. The ordinary Orvlet
   start confirmation appears in the owning window, and the task is created through the same
   `tasks.start` / `createSession` path in Ask before changes. The add-in receives only the outcome
   and task ID, never provider credentials.
4. To apply an answer, the user pastes it into the add-in's **Text to insert** field and presses
   **Replace selection**. Office's `setSelectedDataAsync` updates the then-current selection; no
   document change is automatic.

## Failure behavior

- If Orvlet is not running, the endpoint is unavailable and the pane tells the user to open Orvlet.
- If the certificate is not trusted, Office shows its own trust/load failure; the setup guide keeps
  Orvlet open and directs the user to trust the generated certificate before restarting the Office
  app.
- Missing Office selection, unsupported host APIs, invalid workspace, oversized request, unexpected
  Host/Origin, bad JSON, or an untrusted certificate fails closed with an English explanation.
- Main closes the listener with the app and keeps no selection, task prompt or add-in transcript.

## Verification and qualification

Unit tests cover manifest routing, loopback binding, Host/Origin checks, payload validation, workspace
identity forwarding, confirmation-gated task start, and selection read/replace call adapters. The
actual manifest must still be sideloaded and exercised in installed Word, Excel, and PowerPoint on
macOS; those live Office.js and certificate-trust checks cannot be inferred from unit tests.

## Setup and immutable handoff admission

The CreateDocument result offers **Set up Orvlet add-in** for a known Office document in the task's
own local workspace. UI invokes the public `IPlatformService.setupOfficeAddin` operation. The
preload and existing Main IPC sender gate route that explicit action to the Main-owned setup
controller. Main serializes setup/restore, uses the existing certificate/manifest helpers, and
starts the fixed-port listener only after explicit setup or detection of a previously installed,
unchanged Orvlet manifest. Startup restore reads the existing certificate; it never creates or
trusts one. Missing assets/certificate or an occupied port produces a readable error and no retry.
Packaged resources include exactly the Office manifest and pane assets. Shutdown aborts outstanding
requests and closes the listener, including a listener that was still starting.

The pane's **Read selection** creates a random, ephemeral document-context ID. This is an opaque
pane identity, not a filename, persistent document ID, bookmark, authentication proof or file hash.
Office owns the document; its context object and available document locator are compared locally
before/after asynchronous work. The locator is never sent to Orvlet. An unsaved document can be used
without inventing a path. The pane refuses Ask until a selection read has been accepted for that
context. Editing the selected text or request, choosing another workspace, reading another
selection, or replacing the Office context invalidates older feedback. A selection snapshot is
editable task context; it does not promise an enduring Office range or detect every same-text
selection change in the document. Replacement remains an explicit action on the then-current
selection, and does not automatically apply a task answer.

An Ask sends the existing workspace key and bounded prompt with a required version-1 envelope:
`requestId`, `documentId`, supported Office `host`, and monotonic pane-draft `revision`. IDs are UUIDs;
revision is a nonnegative safe integer. The HTTPS host rejects missing, malformed or unknown
identity fields before asking a window. Success echoes that exact envelope and workspace alongside
the actual task ID. The pane accepts only its still-current request's matching echo and shows its
task ID. It never guesses a task ID or attaches an answer from another task.

Main discovers workspaces through the existing runtime-validated window relay. Keys remain exact
`workspaceIdentity?.trim() || workspacePath` values; no filename or display-name fallback chooses
a remote workspace. Main holds at most one Office confirmation request, bounds its lifetime, and
uses the existing confirmation sheet. After confirmation it rechecks the exact window and workspace
owner before sending `tasks.start` with mode `ask`. The Local Host owns task/session state and
retains the existing CommandInbox admission and remote routing rules. Main retains no document
selection, task cache or transcript. The existing confirmed-local-request relay delivery kind is
reused; this does not enable the MCP server or bypass task-start confirmation.

Abort, window loss, owner change, deadline or app shutdown before task admission refuses the
request. A disconnected pane cannot approve a task. If a start or Office write was already admitted,
abort does not promise rollback; stale completion is suppressed and the user may inspect Orvlet for
an already-started task. The envelope is client-attested provenance under the existing local
Host/Origin boundary, not fabricated authentication or a new entitlement.

Source/adapter tests cover this complete wired route and its refusal ordering. Actual installation,
Keychain trust, Microsoft Office.js CDN loading, installed Word/Excel/PowerPoint selection APIs,
normal packaged model/Host task execution and document replacement remain separate operator gates.
No unit or synthetic Office adapter test establishes those gates.

Request IDs correlate one explicit click and its response. The pane never automatically retries an Ask, and Main does not keep a durable request or outcome cache. Reloading the pane does not imply exactly-once replay. A disconnected request may already have been admitted; the pane directs the user to inspect Orvlet before retrying.

Task result navigation stays with the confirmed BrowserWindow owner. It never falls back to another window merely because that window owns a Local Host. If that owner disappears after admission, report that the task may already exist and ask the user to inspect Orvlet; do not redirect its identity to another workspace.
