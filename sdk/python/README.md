# Orvlet Python SDK

Drive the Orvlet agent from Python: start the agent CLI (`orvlet acp`), open a session in a folder,
send prompts, stream the events and answer tool approvals yourself. Or talk to the running Orvlet
app through its MCP bridge. Python 3.10+, standard library only, Apache-2.0. The specification is
[`specs/python-sdk.md`](../../specs/python-sdk.md).

```python
from orvlet import OrvletClient, allow_once_if

# Approvals are denied unless your handler allows them; there is no "approve everything".
handler = allow_once_if(lambda request: request.tool_kind == "read")

with OrvletClient(["node", "/path/to/orvlet.cjs"], approval_handler=handler) as orvlet:
    session = orvlet.new_session("/path/to/project")
    result = orvlet.prompt(session.session_id, "What does this project do?")
    print(result.text)
```

The CLI uses the providers and models configured in Orvlet. Without `command`, the SDK runs
`ORVLET_CLI` (a path to `orvlet.cjs` or an executable) or `orvlet` from `PATH`.

Examples are in `examples/`. Tests: `python3 -m pytest -q` in this folder (the real-CLI tests need
Node 26.12.0 or later and a built CLI bundle, `node scripts/build-desktop-agent-cli.mjs`, and are skipped
otherwise). The protocol schema in `orvlet/_schema/acp_v1.json` is generated with
`pnpm exec tsx sdk/python/scripts/export-protocol-schema.ts` from the repository root.

Nothing in the Orvlet app depends on this SDK.
