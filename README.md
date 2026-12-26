<p align="center">
  <a href="https://orvlet.app">
    <img src="docs/assets/orvlet-hero.svg" alt="Orvlet — Your machine. Your models. Your code. Local-first AI desktop workbench and native Apple Silicon MLX/GGUF engine for macOS." width="100%" />
  </a>
</p>

<p align="center">
  <strong>
    <a href="https://github.com/PhilipJohnBasile/orvlet/releases/latest">Download macOS DMG (v2026.12.24.1)</a>
    &nbsp;&middot;&nbsp;
    <a href="https://orvlet.app">Website &amp; Docs</a>
    &nbsp;&middot;&nbsp;
    <a href="#native-apple-silicon-inference-speed">Benchmarks</a>
    &nbsp;&middot;&nbsp;
    <a href="#architecture--trust-boundaries">Architecture</a>
    &nbsp;&middot;&nbsp;
    <a href="#what-your-mac-can-hold-offline">Memory Guide</a>
    &nbsp;&middot;&nbsp;
    <a href="https://github.com/PhilipJohnBasile/orvlet/issues?q=is%3Aissue+is%3Aopen+label%3A%22help+wanted%22">171 Help Wanted Issues</a>
    &nbsp;&middot;&nbsp;
    <a href="https://github.com/PhilipJohnBasile/orvlet/discussions">Discussions</a>
  </strong>
</p>

<p align="center">
  An open-source, local-first AI coding workbench, native <strong>Apple Silicon MLX &amp; GGUF inference engine</strong>, local RAG &amp; document studio, browser/app agent, and MLX fine-tuning lab for macOS.<br />
  <strong>Zero accounts. Zero telemetry. Zero vendor lock-in. Apache-2.0.</strong>
</p>

---

## Why Orvlet

Running AI locally for real engineering work usually means gluing together half a dozen tools that were never built to share a workspace or a permission boundary: a cloud-first IDE, a separate local model daemon, a CLI agent, a browser automation script, a document search tool, and standalone fine-tuning notebooks. Every boundary leaks context, fights for unified memory, or quietly phones home.

**Orvlet puts the entire workflow inside one local-first macOS workbench under one plain-English approval and sandbox model:**

- **One local host, zero cloud control plane.** Projects, chat histories, tasks, memory, and settings stay in local SQLite on your Mac (`~/.orvlet`). Pick a local model and prompts never leave your machine.
- **Native Apple Silicon speed built in.** The bundled **Orvlet Engine** (Swift + MLX + `llama.cpp`) binds to `127.0.0.1`, starts only when you ask for a local model, pins a dedicated Fill-in-the-Middle (FIM) sidecar so inline code completions never evict your main chat model, and exposes OpenAI-, Anthropic-, and Ollama-compatible routes.
- **Plain-English approvals before side effects.** File edits show diffs before writing. Commands, URLs, browser actions, and opt-in Mac Computer Use ask first. Turn on the **macOS Seatbelt sandbox** to enforce filesystem and network allowlists at the OS level, or flip **Work offline** to block outbound traffic.
- **No model vendor preselected.** Use the built-in Orvlet Engine, connect **Ollama**, **LM Studio**, **llama.cpp**, **MLX LM**, **Nonian**, **Wisp**, or **Apple Foundation Models**, or plug in your own **Anthropic**, **OpenAI**, or custom OpenAI-compatible API key.
- **Full MCP 2.x (`2026-07-28`) ecosystem.** Orvlet acts as both an MCP client (with `/server:skill` slash autocomplete and built-in `ffmpeg` / game-tools servers) and an MCP server, plus an ACP server (`orvlet acp`) for VS Code and Zed.
- **Real engineering honesty.** Every feature row in [`LEDGER.md`](LEDGER.md) only counts as built after running for real in the app, CLI, or model (`3,189 / 3,502` built — `91.1%`), and every benchmark publishes both wins and remaining gaps openly.

### How Orvlet compares

| Capability | Orvlet | Cloud-First AI IDEs | Standalone Local Runners |
| :--- | :---: | :---: | :---: |
| **Account or cloud sign-in required** | **Never** | Usually required | Never |
| **Telemetry, analytics, or crash uploads** | **0 bytes** | Opt-out / required | Varies |
| **Built-in native MLX & GGUF inference engine** | **Yes** (`127.0.0.1`, on-demand) | No | Yes (inference only) |
| **Pinned FIM sidecar (inline completions without evicting chat model)** | **Yes** (dual-slot) | Cloud FIM only | Manual / single-slot |
| **Editor (LSP/DAP/Tests), Terminal, Git Worktrees & 3-Way Merge** | **Yes** | Yes | No |
| **Plain-English diff/command approvals + macOS Seatbelt sandbox** | **Yes** (OS-enforced) | Partial / IDE-only | No |
| **Local folder & PDF OCR RAG + Word/Excel/LaTeX + Interactive UI cards** | **Yes** | Limited / cloud | Basic chat upload |
| **Built-in LoRA / DoRA / QLoRA / DPO / KTO / GRPO training & sealed evals** | **Yes** (Apple Silicon MLX) | No | No |
| **Isolated per-task browser, GIF capture & opt-in Mac Computer Use** | **Yes** | Separate / cloud | No |
| **Open-source license** | **Apache-2.0** | Proprietary / mixed | Mixed |

---

## Everything in one workspace

<p align="center">
  <img src="docs/assets/orvlet-pillars.svg" alt="Eight capability pillars of Orvlet: Code and Git, Native Apple Silicon Engine, Agents and Workflows, Local Training and Evals, Browser and Mac Control, Documents and RAG, Zero-Telemetry Security, and Connected MCP 2.x Ecosystem." width="100%" />
</p>

<details>
<summary><strong>Explore what ships inside each pillar</strong></summary>

1. **Code, Terminal & Git** — Built-in LSP diagnostics, hover, go-to-definition, DAP debugger, Test Explorer, typing-through inline FIM ghost completions, Git worktrees for parallel branches, 3-way merge conflict resolution, and an integrated terminal with OSC 7577 shell integration.
2. **Bundled Orvlet Engine** — Native Swift MLX + `llama.cpp` server on `127.0.0.1` with bearer-token auth, dual-slot pinned FIM sidecar, 4/8-bit KV cache quantization, quantize-on-load, MixQ, weight paging, prefix cache persistence, local speech-to-text & text-to-speech, and optional TLS LAN engine sharing between your Macs.
3. **Agents & Durable Workflows** — Personal **Dots** agent, parallel subagents, Git worktree fan-out, structured slash workflows (`/review`, `/research`, `/boost`, `/teamwork`, `/loop`, `/commit`, `/compact`), automatic context compaction with checkpoint rewind, and live stall detection.
4. **Local Model Lab & Evals** — Run LoRA, DoRA, QLoRA, full fine-tuning, structured REAP pruning, and preference/RL training (**DPO**, **KTO**, **GRPO**, **RLVR**) with exact checkpoint resume right on Apple Silicon, plus sealed holdout verification and a blind side-by-side Model Arena.
5. **Observation & Automation** — Isolated per-task browser with CSS element picker, console/network logs, DevTools inspection, and GIF recordings — plus opt-in macOS Computer Use with a global instant stop hotkey.
6. **Documents, RAG & Interactive UI Cards** — Local hybrid RAG over project folders and PDF OCR with source citations, Word tracked changes, Excel/PowerPoint/LaTeX support, and interactive inline `orvlet-ui` cards (calculators, data charts, SVG/HTML previews).
7. **Security & Privacy Boundaries** — Plain-English approvals for edits, shell commands, and outbound URLs; macOS Seatbelt command sandboxing; macOS Keychain credential storage; Secure Enclave-signed audit logs; solid-block image redaction before sending screenshots to a model; folder trust prompts; and Touch ID App Lock.
8. **Connected & Open Surfaces** — Same agent engine across the Electron desktop app, experimental native SwiftUI/AppKit macOS shell (`apps/orvlet-mac`), `orvlet` CLI & interactive TUI, zero-relay LAN phone companion (QR paired), VS Code / Zed ACP (`orvlet acp`), SSH / Docker / Dev Containers, and bundled offline **Orvlet Guide** documentation.

</details>

---

## Native Apple Silicon inference speed

The bundled **Orvlet Engine** compiles Apple's MLX Swift stack and `llama.cpp` into one local binary tuned for Apple Silicon unified memory. You do not have to install Python, Homebrew runtimes, or background daemons to run local models fast.

<p align="center">
  <img src="docs/assets/orvlet-decode-benchmarks.svg" alt="Same-Mac Apple M5 Max decode tokens-per-second benchmarks comparing Orvlet Engine MLX and GGUF against llama.cpp, mlx-lm, Ollama, and LM Studio across six open-weight model families." width="100%" />
</p>

> **Methodology & published gaps:** All numbers above were measured on one **Apple M5 Max** from Orvlet's published same-Mac speed benchmarks (with 64/64 greedy token parity verified on Qwen3 0.6B and matching greedy output hashes verified on Qwen3 8B). Orvlet publishes where other runtimes still lead, too:
> - On **Qwen3 0.6B**, `oMLX` reached `500.9 tok/s` vs Orvlet MLX's `457.4 tok/s` (with a char-0 output mismatch on `oMLX` in that run).
> - On **Qwen3.8 27B**, `MTPLX` reached `47.0 tok/s` vs Orvlet MTP's `42.3 tok/s`.
> - On **GPT-OSS 20B**, Orvlet GGUF led decode (`157.3 tok/s`), while Orvlet MLX (`112.4 tok/s`) trailed `mlx-lm` (`115.1 tok/s`) and GGUF prompt prefill (`2,158 tok/s`) still trails `Ollama` (`3,685 tok/s`) and `llama.cpp` (`3,311 tok/s`).
>
> Full runtime breakdowns and memory sizing live at [orvlet.app/open-models](https://orvlet.app/open-models/) and [`specs/orvlet-engine.md`](specs/orvlet-engine.md).

---

## What your Mac can hold offline

No model weights are bundled in the installer (0 MB shipped), so you pick exactly what fits your Mac's unified memory. Orvlet's model library automatically calculates hardware fit badges (`Fits` at <= 60% RAM, `Tight` at <= 80% RAM) using the 4-bit rule of thumb (`~0.6 GB` per billion parameters).

<p align="center">
  <img src="docs/assets/orvlet-memory-tiers.svg" alt="Apple Silicon unified memory guide from 16 GB to 512 GB showing comfortable 4-bit local model sizes and workloads in Orvlet." width="100%" />
</p>

### Works with any local or cloud model

| Runtime / Provider | Mode | Highlights |
| :--- | :--- | :--- |
| **Orvlet Engine (Built-in)** | Local (MLX + GGUF) | Starts on demand on `127.0.0.1`, pinned FIM sidecar, 4/8-bit KV cache, quantize-on-load, MixQ, weight paging, local STT/TTS |
| **Ollama / LM Studio / llama.cpp / MLX LM** | Local or LAN | Auto-detected or added by base URL; fetch models without restarting |
| **Nonian & Wisp** | Local / Open Weights | First-class templates for published open-weight coding & reasoning checkpoints |
| **Apple Foundation Models** | On-Device macOS | Uses Apple's native on-device model framework when available ([docs](docs/apple-foundation-models.md)) |
| **Anthropic / OpenAI / OpenAI-Compatible** | Cloud (BYOK) | Bring your own API key stored in macOS Keychain — never proxied through Orvlet servers |

---

## Architecture & trust boundaries

Orvlet keeps state ownership strictly singular: **Electron Main** owns native windows and OS processes, while each window's **Local Host** owns its workspace sessions, leases, SQLite history, and agent stdio lifecycle. Every tool call crosses an explicit trust boundary before touching your disk, shell, browser, or network.

<p align="center">
  <img src="docs/assets/orvlet-architecture.svg" alt="Four-layer Orvlet local-first architecture showing surfaces, the red dashed trust and isolation boundary, per-window local host runtime, and on-demand local inference, training, and remote execution." width="100%" />
</p>

### How every agent action is gated

```mermaid
flowchart LR
    U["You (Prompt or Slash Command)"] --> H["Local Host & Agent Runtime<br/>(stdio · single-owner lease)"]
    H --> P["Proposed Action<br/>(File diff · Shell · Browser · URL)"]
    P --> G{"Trust & Approval Gate<br/>(Plain-English diff & policy)"}
    G -->|"Denied or Cancelled"| R["Blocked · No side effect"]
    G -->|"Approved"| S["macOS Seatbelt Sandbox<br/>(FS & network allowlist)"]
    S --> E["Execution & Verification<br/>(Local, SSH, or Dev Container)"]
    E --> A["SQLite Session + Signed Audit Log<br/>(~/.orvlet · Instant Rewind)"]
```

### Privacy commitments

- **No account, no telemetry, no analytics, no crash uploads.** Nothing leaves your Mac unless you intentionally use a cloud model API key, run web search/browsing, download a model, or check for updates.
- **Work offline mode.** Flip **Work offline** to lock down network tools and keep every session strictly on your Mac.
- **Signed, user-controlled updates.** Orvlet checks a cryptographically signed release feed (Ed25519) on GitHub and tells you when a new version is available. It never downloads or installs updates silently, and you can disable update checks in Settings.
- **Verifiable boundaries.** Read [`docs/safety-and-permissions.md`](docs/safety-and-permissions.md), [`SECURITY.md`](SECURITY.md), and [`specs/standalone-desktop.md`](specs/standalone-desktop.md).

---

## Verification-gated engineering & footprint

Orvlet is built under a strict verification bar: features in [`LEDGER.md`](LEDGER.md) are only marked **Built** after passing real execution in the app, CLI, or model runtime — never from mock-only tests. Every desktop release ships with a reproducible footprint receipt, CycloneDX SBOM, SHA-256 checksums, and provenance JSON.

<p align="center">
  <img src="docs/assets/orvlet-verification-footprint.svg" alt="Orvlet verification ledger showing 3,189 of 3,502 tracked rows built (91.1%) and packaged macOS footprint of 157 MB notarized DMG, 427.7 MB installed, and 1.04 second median launch." width="100%" />
</p>

---

## Install in 30 seconds

### macOS Apple Silicon (recommended)

1. Download **`Orvlet-2026.12.24.1-darwin-arm64.dmg`** (`157 MB`) from the [**latest GitHub Release**](https://github.com/PhilipJohnBasile/orvlet/releases/latest).
2. *(Optional)* Verify the SHA-256 checksum against the release's [`SHA256SUMS`](https://github.com/PhilipJohnBasile/orvlet/releases/tag/v2026.12.24.1):
   ```sh
   shasum -a 256 Orvlet-2026.12.24.1-darwin-arm64.dmg
   # Expected (v2026.12.24.1):
   # 754f45de4ff4cdf3fc2a384b69dbb9245583a16e0208b860e8850896754edb6b
   ```
3. Open the disk image and drag **Orvlet** to **Applications**.

Every release binary is **signed with an Apple Developer ID**, **notarized by Apple**, and accompanied by `SHA256SUMS`, `sbom.cdx.json` (CycloneDX SBOM), `release-provenance.json`, and an Ed25519-signed `orvlet-release-feed.json`.

### First launch walkthrough

1. Choose **Get started**. If Orvlet detects a compatible local model already on your Mac, select **Use this** — or download an open-weight model from the built-in Library.
2. To connect Ollama, LM Studio, llama.cpp, or a cloud API key instead, choose **Skip for now** → **Add a model provider** → verify your base URL and click **Fetch models**.
3. Choose **Open folder**, review the folder trust prompt, keep **Ask before changes** enabled, and ask Orvlet to run a failing test, inspect the diff, and rerun the test.

---

## Build from source & CLI / TUI

**Prerequisites:** Apple Silicon Mac running **macOS 27 or later**, Xcode, **Node.js `26.12.0`**, and **pnpm `10.33.2`**. To compile the optional native Swift **Orvlet Engine**, also install **CMake**, **Rust / Cargo**, and the **Xcode Metal toolchain**.

```sh
git clone https://github.com/PhilipJohnBasile/orvlet.git
cd orvlet
pnpm bootstrap       # install dependencies, build packages & native helpers
pnpm dev:desktop     # launch the desktop workbench
```

**Fast start without compiling the native MLX/GGUF engine** (ideal if you already use Ollama, LM Studio, llama.cpp, or cloud API keys):

```sh
ORVLET_SKIP_ORVLET_ENGINE=1 pnpm bootstrap
pnpm dev:desktop
```

> If setup reports a missing Electron archive, run `pnpm rebuild electron` with network access, then rerun `pnpm bootstrap`. Setup verifies the archive checksum before repairing an incomplete install.

### `orvlet` CLI, Interactive TUI & ACP Server

The exact same agent runtime runs from your terminal or editor (the first two commands need no model configured):

```sh
pnpm orvlet --help                                 # CLI & interactive TUI options
pnpm orvlet doctor                                 # inspect local environment & runtimes
pnpm orvlet exec "Summarize this repository"       # one-shot prompt execution
pnpm orvlet acp                                    # run as an ACP server for VS Code / Zed
```

---

## Honest preview scope & limits

Orvlet is an active **public preview**. Before diving in, here is what it does — and does not — claim today:

- **Platform scope:** Desktop builds target **Apple Silicon Macs on macOS 27 or later**. There is no Windows or Intel Mac desktop build. Remote workspaces over SSH support **Linux and macOS** hosts.
- **No bundled weights:** The 157 MB download includes the Swift MLX/GGUF engine, not model checkpoints. Models are downloaded only when you choose them (or connected from an existing server).
- **Experimental surfaces:** The native SwiftUI/AppKit/`WKWebView` macOS shell (`apps/orvlet-mac`) and opt-in macOS Computer Use are preview features; the Electron desktop app and `orvlet` CLI/TUI are the primary surfaces.
- **Open work:** `202` rows in [`LEDGER.md`](LEDGER.md) are partly built and `88` wait on maintainers or hardware checks. Every open contributor item is tracked transparently as a GitHub issue.

---

## Documentation

| Resource | What you'll find |
| :--- | :--- |
| [**orvlet.app**](https://orvlet.app) | Product docs, open-model hardware guide, changelog, and release downloads |
| [**`specs/`**](specs/) | Authoritative behavioral specs for every subsystem (start with [`specs/standalone-desktop.md`](specs/standalone-desktop.md) and [`specs/orvlet-engine.md`](specs/orvlet-engine.md)) |
| [**`LEDGER.md`**](LEDGER.md) | Live verification totals by status and product area |
| [**`docs/safety-and-permissions.md`**](docs/safety-and-permissions.md) | Approval gates, macOS Seatbelt sandboxing, redaction, and network boundaries |
| [**`docs/development.md`**](docs/development.md) | Contributor build commands, local verification gates, and architecture checks |
| [**`docs/outside-mcp-clients.md`**](docs/outside-mcp-clients.md) | Connecting external MCP 2.x clients and editor ACP integrations |
| [**`docs/extensions.md`**](docs/extensions.md) | Building and installing Orvlet extensions and slash skills |
| [**`DESIGN.md`**](DESIGN.md) & [**`CONTEXT.md`**](CONTEXT.md) | Visual design language, layout system, and product vocabulary |

---

## Contributing

Orvlet is built in the open by **Wisp Science Lab** and contributors. Whether you care about Swift/MLX inference kernels, Electron/React UX, MCP 2.x integrations, or local model evaluations, there is concrete, spec-backed work waiting:

- Browse [**171 open `help wanted` issues**](https://github.com/PhilipJohnBasile/orvlet/issues?q=is%3Aissue+is%3Aopen+label%3A%22help+wanted%22) — each includes an explicit **"Done when"** acceptance criterion.
- Join [**GitHub Discussions**](https://github.com/PhilipJohnBasile/orvlet/discussions) for showcase threads, local model tuning tips, and design Q&A.
- Read [**`CONTRIBUTING.md`**](CONTRIBUTING.md) and follow our [**Code of Conduct**](CODE_OF_CONDUCT.md).
- Report security issues privately using [**`SECURITY.md`**](SECURITY.md) (GitHub Private Vulnerability Reporting is enabled).

---

## License & provenance

Orvlet is licensed under the [**Apache License, Version 2.0**](LICENSE).

- Orvlet is derived from **ZCode** (Copyright 2026 Z.AI Co., Ltd, Apache License 2.0). Orvlet is an independent, local-first project with hosted-service integrations removed; it is not affiliated with or endorsed by Z.AI Co., Ltd.
- Full copyright attributions, component licenses (including MLX, `mlx-swift`, `llama.cpp`, and upstream credits), and trademark terms are documented in [**`NOTICE.md`**](NOTICE.md), [**`THIRD-PARTY-NOTICES.md`**](THIRD-PARTY-NOTICES.md), and [**`TRADEMARK.md`**](TRADEMARK.md).
