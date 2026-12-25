# Automated Diff Security & Vulnerability Review

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview

The Diff Security & Vulnerability Review provides a deterministic, local-first security analyzer that scans git diffs (both unstaged and staged changes, as well as commit ranges) for critical vulnerabilities, hardcoded secrets, dangerous shell patterns, insecure permissions, and unescaped path traversals.

Inspired by Cursor Security Review and Claude Code security heuristics, this service runs entirely on-device, offering instantaneous feedback and actionable diff fixes before changes are committed or pushed.

## Security Rules & Detection Categories

1. **Secret & Credential Leaks (`secret_leak`)**:
   - Detects API keys (OpenAI `sk-...`, Anthropic `sk-ant-...`, GitHub personal access tokens `ghp_...`, AWS access keys `AKIA...`).
   - Detects private keys (RSA, OpenSSH, PGP) and bearer JWTs accidentally staged.
2. **Command Injection & Dangerous Shell Patterns (`command_injection`)**:
   - Detects destructive command invocations (`rm -rf /`, `rm -rf $DIR` without validation).
   - Detects piped shell executions (`curl ... | sh`, `wget ... | bash`).
   - Detects unquoted variable expansions in shell commands.
3. **Insecure Permissions & Bindings (`insecure_configuration`)**:
   - Detects dangerous permission modifications (`chmod 777`).
   - Detects non-loopback network exposure without authentication (`0.0.0.0` or `INADDR_ANY`).
4. **Path Traversal & Injection (`vulnerable_pattern`)**:
   - Detects unvalidated path joining leading to directory traversal vulnerabilities.

## Invariants & Principles

1. **Local & Deterministic**:
   - Zero outbound network traffic or telemetry.
   - Evaluated via high-speed regex and AST analysis.
2. **Non-Blocking But Explicit**:
   - High and Critical findings highlight prominently in the Git review pane.
   - Users can choose to apply automated safe diff fixes or dismiss findings with explicit reasons.
3. **Reproducible Findings**:
   - Each finding is identified by file path, diff hunk, line number, rule ID, severity, and suggested patch.

## Contract & Key Types

```typescript
export type SecuritySeverity = "critical" | "high" | "medium" | "low" | "info";

export interface SecurityFinding {
  id: string;
  ruleId: string;
  category: "secret_leak" | "command_injection" | "insecure_configuration" | "vulnerable_pattern";
  severity: SecuritySeverity;
  filePath: string;
  lineNumber: number;
  snippet: string;
  message: string;
  remediationAdvice: string;
  proposedFixDiff?: string;
  dismissed?: boolean;
}

export interface DiffSecurityReport {
  scannedFilesCount: number;
  totalFindingsCount: number;
  findings: SecurityFinding[];
  passed: boolean;
  timestamp: number;
}
```
