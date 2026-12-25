# MCP resources, resource templates and roots

MCP servers can expose **resources** (read-only data addressed by a URI: files, records, schemas,
documents) and **resource templates** (URI patterns such as `db://tables/{name}`). Orvlet lets the
agent and the user read them, and tells servers which folders the task works in (**roots**).
Nothing here adds a network path of its own: every request goes to an MCP server the user already
configured and that is connected for the task.

## Agent tools

- When at least one connected MCP server of a task advertises the `resources` capability, the task
  offers two tools. They are registered when the task's MCP connections start, next to the MCP
  tools, and never for a task without such a server (the prompt prefix of other tasks is
  unchanged).
  - `ListMcpResources` — input `{ server?: string }`. Lists the resources and resource templates
    of one server, or of every connected server that advertises resources. The result is text:
    per server, each resource as `uri` with its name, MIME type and description, then each template
    as `uriTemplate` with its name and description. At most 200 resources and 100 templates per
    server are shown; the rest are counted. A server that fails to answer is named with its error;
    the others are still listed.
  - `ReadMcpResource` — input `{ server: string, uri: string }`. Reads one resource
    (`resources/read`). Text contents are returned as text (each item headed by its URI and MIME
    type). Binary contents are not sent to the model: an image (`image/png`, `image/jpeg`,
    `image/gif`, `image/webp`) up to the Read image limit is returned as an image block, anything
    else is described by URI, MIME type and size. Text beyond 100,000 characters is cut and marked.
    A URI produced from a template is read the same way.
- Both tools are read-only and follow the MCP approval rules (`specs/tool-approvals.md`): their
  permission is `mcp` with low risk, so they ask like any other MCP tool unless a rule or mode
  allows them, and a deny rule for the tool name blocks them. `ReadMcpResource` is also refused for
  a server that is not connected in this task (no connection is started by a read).
- In the Compact prompt profile both tools are kept whenever they are registered, like connected
  MCP tools (`specs/provider-neutral-models.md`, "Prompt size"). Minimal never offers them.
- Subagents and workflow actors do not get the resource tools.

## Composer mentions

- In the composer's `@` panel, the **Context** section lists the resources of the task's connected
  servers (not templates), read through the owning Host from the task's agent
  (`IOrvletAgentService.listMcpResources`, protocol method `session/mcp/listResources`; session
  scoped, the CLI answers only from servers connected in that session). A new task without a
  session has no list yet; typing the mention by hand still works.
- Choosing one inserts `@<server>:<uri>` (serialized as the Markdown link
  `[@<server>:<name>](mcp-resource://<server>/<encoded uri>)`).
- When the message is sent, the runtime reads each mentioned resource through `ReadMcpResource`
  (so the normal approval applies) and attaches the contents to the message as model-only context
  (`specs/composer-context-references.md`). A mention of a server that is not connected, or a read
  that is denied or fails, is attached as a one-line note instead.

## Roots

- The MCP client declares the `roots` capability (`listChanged: false`) and answers `roots/list`
  with the task's workspace folder as a `file://` URI named after the folder. The folder is the one
  the connection was started for: the workspace path of the task (for a remote workspace, the path
  on the remote Host that runs the agent). No other folder is ever listed.
- Protocol version 2026-07-28 deprecates roots; servers that negotiate it simply do not ask.

## Inspector

Settings → MCP → **Inspect** lists a connected server's resources and resource templates next to
its tools and prompts, and runs one tool call by hand under the project's rules
(`specs/mcp-server-mode.md`, "Part 2: MCP tool inspector"). It reads from the Host's MCP status
process and never starts a connection.

## Prompts (`prompts/get`) and argument completions (`completion/complete`)

- `McpPort` exposes `getPrompt(request, options?)` (`prompts/get`) and `complete(request, options?)`
  (`completion/complete`) on connected servers without ever starting a disconnected server.
- `getPrompt` checks that the connected server advertises `prompts`, forwards `name` and optional
  string `arguments` under the server's timeout and abort signal, and returns `{ description?, messages }`.
- `complete` checks that the connected server advertises `completions`, forwards `ref` (`ref/prompt` or
  `ref/resource`), `argument` (`name`, `value`), and optional `context.arguments`, and returns
  `{ supported, values, total?, hasMore? }` (when the server does not advertise `completions`, it
  returns `{ supported: false, values: [] }` without sending a request).
- `PooledMcpPort` forwards both methods through the session's leased entry.

## Verification

- `apps/orvlet-cli/packages/core/test/mcp-resource-tools.test.ts`: registration only with a
  resources server, listing and template formatting with caps and per-server errors, text and
  binary read results, the not-connected refusal, and compact profile retention.
- `apps/orvlet-cli/packages/adapters/test/mcp-resources.test.ts`: against an in-process MCP server
  with resources and a `roots/list` request, the adapter lists resources and templates, reads a
  resource and answers roots with the workspace folder.
- Real app: a fake stdio MCP server with resources and a template, listed and read by a local model
  and mentioned from the composer.
