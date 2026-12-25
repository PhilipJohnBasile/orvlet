# Embedded agent conversation: sample host application

A small, separate Node program that shows how your own application can embed the Orvlet agent
conversation UI with `@orvlet/sdk`. It uses only the package's public exports. The specification is
[`specs/embedded-chat-ui.md`](../../../../specs/embedded-chat-ui.md).

- The backend (`server.mjs`) starts the real agent (`orvlet acp`) through `OrvletEmbedHost` with a
  policy it chooses: host-decided approvals, attachments (up to 4 files of 256 KiB), stored sessions
  that can be reopened, and cancellation.
- The page (`public/`) mounts the chat UI in a sandboxed frame with `mountOrvletChatFrame`. The frame
  has an opaque origin; it cannot read this page, its cookie or the page token that authorizes the
  relay. Approval requests appear in the page's own "Host approvals" panel, outside the frame.
- Stored session identities are kept in `$EMBED_DATA_DIR/sessions.json` (mode 0600).
- The server listens on 127.0.0.1 only. Nothing is fetched from another origin.

## Run it

```sh
npm pack ../..                                  # in sdk/node/examples/embedded-chat: builds and packs @orvlet/sdk
npm install ./orvlet-sdk-0.1.0.tgz
EMBED_CWD=/path/to/project EMBED_DATA_DIR=$HOME/.embedded-chat-sample node server.mjs
```

Open the printed `http://127.0.0.1:<port>` address. The agent uses the providers and models
configured for Orvlet on this machine; set `ORVLET_CLI` to a built `orvlet.cjs` or executable when
`orvlet` is not on `PATH`. `EMBED_APPROVALS=embed` lets the frame answer one-time approvals itself
(it never receives options that would save a lasting rule). `PORT` picks the port (default: any free
port).
