# Search results and MCP startup diagnostics

The filesystem adapter orders matching entries by path before applying the requested
offset and limit. Entries within a file retain ripgrep's line and context order.
The native and WASM backends must return the same page for an unchanged directory.

If the macOS sandbox reports that it could not execute the configured stdio MCP
server because the executable was missing, the failed status identifies the spawn
failure. The status row does not include the command or arbitrary subprocess
output. The existing bounded, sanitized stderr tail remains available for diagnosis.

For interactive terminals on macOS, the adapter uses the spawn helper beside the
loaded node-pty native binding. If its owner execute bit was lost during
installation, the loader restores that bit before opening a terminal.
