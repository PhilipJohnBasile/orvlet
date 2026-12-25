<h1 align="center">Orvlet</h1>

<p align="center"><strong>Your machine. Your models. Your code.</strong></p>

<p align="center">
A local-first AI workspace for Apple Silicon Macs. Choose a model, open a project and review
what the agent wants to change. No Orvlet account is required.
</p>

---

Orvlet is a desktop app (plus an `orvlet` command-line tool) where an AI agent works on your projects: it reads and
edits code, runs commands, searches your documents and the web, and can operate other apps, always within the
approvals you set. It can run models itself with the built-in **Orvlet Engine** (MLX and GGUF on Apple Silicon), or use
a model on your network, or a cloud provider with your own API key. No model or vendor is preselected.

- **Local-first.** Projects, tasks and settings live on your computer. Choose a local model to keep prompts on your Mac.
- **Privacy.** No Orvlet account, telemetry, analytics, crash uploads or forced updates.
- **You stay in control.** Edits and commands ask first. Folder trust and an activity ledger are built in, and you can turn on a command sandbox in Settings.
- **Models and tools.** Built-in MLX/GGUF engine, any OpenAI-compatible server (Ollama, LM Studio, llama.cpp, MLX LM, Nonian, Wisp), or a cloud API key, plus full MCP 2.x (`2026-07-28`) client and server support.
- **Desktop, native preview, and terminal.** The same agent in the Electron desktop app, an experimental native SwiftUI/AppKit/`WKWebView` macOS shell (`apps/orvlet-mac`), and the `orvlet` CLI and TUI, plus a bundled offline **Orvlet Guide** skill.

## Status

Orvlet is a **preview** for Apple Silicon Macs running **macOS 27 or later**. There is no Windows or Intel Mac desktop
build. Remote workspaces over SSH support Linux and macOS hosts.

## Install

Download the disk image from the [latest release](../../releases/latest), open it and drag Orvlet to Applications. The
app is signed with a Developer ID and notarized by Apple. Each release lists SHA-256 checksums, a software bill of
materials and a provenance record.

Orvlet checks for new versions with a signed feed and tells you when one is ready. You choose when to download and
install it, or turn the check off in Settings.

## Build from source

Use an Apple Silicon Mac running macOS 27 or later with Xcode, Node.js 26.12.0 and pnpm 10.33.2.
The first build downloads dependencies. To build the optional Orvlet Engine, install CMake,
Rust with Cargo and the Xcode Metal toolchain. You can skip that step if you use a provider
or an existing local model server.

Clone the project or unpack a complete source archive. From an archive, start with
`pnpm bootstrap` inside the extracted folder.

```sh
git clone https://github.com/PhilipJohnBasile/orvlet.git
cd orvlet
pnpm bootstrap       # install dependencies and build the packages
pnpm dev:desktop     # run the desktop app
```

To skip the optional native inference engine, run `ORVLET_SKIP_ORVLET_ENGINE=1 pnpm bootstrap`.
You can still connect to a provider or a local model server. If setup reports a missing Electron
archive, run `pnpm rebuild electron` with network access, then rerun `pnpm bootstrap`. Setup
checks the archive's checksum before using it to repair an incomplete installation.

On first launch, choose **Get started**. If Orvlet finds a compatible model on your Mac,
select **Use this**. You can also download a suggested model when one is available.
To connect an existing server or use your own API key, choose **Skip for now**, then
**Add a model provider**. For a local server, check its base URL before choosing **Fetch models**.

Choose **Open folder** and review the trust prompt. For a first task, keep **Ask before changes**
on and ask Orvlet to run a failing test, propose a fix and rerun the test. You can review the
diff before approving the edit.

### Command line

Run the bundled CLI from the project root after setup. The first two commands need no
model. Configure a provider before trying the third.

```sh
pnpm orvlet --help
pnpm orvlet doctor
pnpm orvlet exec "Summarize this repository"
```

## Privacy

Cloud models receive the prompts and context you send them. Web searches, opening web pages
and downloading models also use the network. Choose **Work offline** to restrict network
activity. Orvlet asks GitHub for new versions and verifies the signature of the answer. You can
turn this off in Settings. Orvlet never downloads or installs an app update on its own. See [SECURITY.md](SECURITY.md) and the specs in
[specs/](specs/), starting with [specs/standalone-desktop.md](specs/standalone-desktop.md).

## Documentation

- [orvlet.app](https://orvlet.app): product documentation, feature scope, and release status.
- [specs/](specs/): how each feature is specified and verified.
- [LEDGER.md](LEDGER.md): how many tracked features work today, and where the open work is.
- [DESIGN.md](DESIGN.md) and [CONTEXT.md](CONTEXT.md): interface design and vocabulary.
- [docs/development.md](docs/development.md) and [docs/safety-and-permissions.md](docs/safety-and-permissions.md): local verification, permissions, and contributor workflow.

## Contributing

Issues and pull requests are welcome. Open work is in the [issues labelled `help wanted`](../../issues?q=is%3Aissue+is%3Aopen+label%3A%22help+wanted%22). Read [CONTRIBUTING.md](CONTRIBUTING.md) first and follow the
[Code of Conduct](CODE_OF_CONDUCT.md). Report security problems privately as described in [SECURITY.md](SECURITY.md).

## License

[Apache License 2.0](LICENSE). Third-party notices are in [NOTICE.md](NOTICE.md) and
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
