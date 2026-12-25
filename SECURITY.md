# Security policy

## Reporting a vulnerability

Please do not report security problems in a public issue, pull request or discussion.

Report them privately to the maintainer, [@PhilipJohnBasile](https://github.com/PhilipJohnBasile),
through GitHub: use **Report a vulnerability** on the repository's Security tab when it is available,
or email [pbasile@basilecom.com](mailto:pbasile@basilecom.com).

Include what you can:

- the Orvlet version or commit, macOS version and Mac model;
- the affected area (for example approvals, command sandbox, Computer Use, Browser Use, plugins or
  MCP, credential storage, the self-hosted web server);
- steps to reproduce and what an attacker gains.

Never include real API keys, tokens, passwords or private project content. Use placeholders or
throwaway credentials.

## Scope

Orvlet runs an AI agent with access to your files, shell, browser and, when enabled, other apps.
Issues that break the documented boundaries are in scope: approvals being bypassed, Full access
reached without the user's choice, sandbox escapes, credentials leaving the OS credential store or
reaching the renderer, unexpected network requests, and prompt-injection paths that act without an
approval. The intended boundaries are described in
[docs/safety-and-permissions.md](docs/safety-and-permissions.md) and the specs it links.

A model producing wrong or harmful output inside the permissions you granted is a known risk, not a
vulnerability by itself. Vulnerabilities in third-party dependencies should also be reported
upstream.

## Supported versions

Orvlet is a preview. Fixes land on the main development line and ship in the next release, so please
test with the [latest release](https://github.com/PhilipJohnBasile/orvlet/releases/latest) first. There
are no maintained release branches.
