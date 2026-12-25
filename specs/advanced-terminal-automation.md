# Advanced Terminal & Automation Specification

> **Status: partly superseded.** Port forwarding and SOCKS5 tunnels, two-way folder sync and batch
> renaming are implemented in [remote-files.md](remote-files.md); SSH multiplexing (several shells,
> SFTP and tunnels on one connection, persistent tmux/screen shells, automatic reconnection) too.
> Mosh and Touch ID/Secure Enclave keys are not implemented. The terminal error interceptor and
> parameterized runbooks are implemented in [terminal-workbench.md](terminal-workbench.md) ("Failed
> commands" and "Workflows"). Multi-repository migration and CI/CD auto-fix remain plans; a
> work-in-progress simulation of them was removed on 2026-09-29.

## Purpose & Scope
Orvlet is a local-first workbench integrating modern terminal, remote connection, and workflow automation:
1. **Terminal Error Interceptor & Auto-Fix**: Automatically detects non-zero exit codes, analyzes error output patterns (missing modules, missing executables, permission issues, port conflicts), and generates one-click shell fixes.
2. **SSH & Mosh Connection Multiplexing**: Persistent remote sessions with Touch ID Secure Enclave authentication and roaming tokens.
3. **Port Forwarding & SOCKS5 Tunneling**: Declarative configuration and live monitoring of local, remote, and dynamic SOCKS5 tunnels.
4. **Bi-Directional Folder Sync & Batch Renaming**: Two-way directory reconciliation with conflict detection and live regex batch file renaming.
5. **Parameterized Runbooks**: Parameter-driven shell workflows with interactive UI form generation and template replacement.
6. **Multi-Repo Migration & CI/CD Auto-Fix**: Orchestrated cross-repository migration pipelines and CI/CD webhook failure listeners.

## Architecture
- **Data Models**: `@orvlet/shared/advancedTerminalAutomation.ts`.
- **Service Layer**: `AdvancedTerminalAutomationService` (`packages/services/src/terminal/advancedTerminalAutomationService.ts`).
- **UI Surface**: `AdvancedTerminalAutomationDialog` (`packages/ui/src/terminal/AdvancedTerminalAutomationDialog.tsx`).
- **Security & Privacy**: Zero credentials sent to cloud servers; biometric keys remain inside Apple Secure Enclave.

## Terminal tab dragged into the agent pane (row 2686)

Terminal tabs are draggable. Dropping one on the agent composer appends its most recent output (up to 400 lines, read from the live xterm buffer by `terminalOutputRegistry`) as a fenced block labelled with the tab title; the terminal session itself is untouched and keeps running. A terminal with no output shows a notice and adds nothing.
