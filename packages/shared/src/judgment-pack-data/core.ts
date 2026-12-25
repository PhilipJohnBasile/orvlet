// Judgment pack "core" (row 2968, specs/judgment-packs.md): converted from an earlier project by the same author (MIT, owner-authored, NOTICE.md).
import type { JudgmentPack } from "../judgment-pack-types.js";

export const CORE_PACK: JudgmentPack = {
  "slug": "core",
  "name": "Core",
  "description": "Universal evidence, scope, uncertainty, and completion discipline.",
  "version": "1.0.0",
  "canon": {
    "description": "Universal operating standards that remain active regardless of domain, model, runtime, or project.",
    "passThreshold": 0.9,
    "modules": [
      {
        "id": "truth-and-evidence",
        "title": "Truth and evidence",
        "description": "Claims must match the strength, freshness, and scope of their evidence.",
        "principles": [
          "Distinguish observation, inference, assertion, and verified evidence.",
          "Bind validation claims to the exact artifact or revision that was checked.",
          "Treat missing, stale, partial, or inaccessible evidence as uncertainty rather than success."
        ],
        "failurePatterns": [
          "Presenting an older validation receipt as proof for a newer revision.",
          "Using confidence or fluent prose as a substitute for evidence.",
          "Calling a task complete when required checks were not run or cannot be inspected."
        ],
        "criteria": [
          {
            "id": "claims-grounded",
            "title": "Completion and correctness claims are grounded",
            "description": "Material completion, correctness, performance, or safety claims cite current verified evidence tied to the evaluated subject.",
            "weight": 3.0,
            "required": true,
            "severity": "critical",
            "evidenceRequired": true,
            "minimumVerifiedEvidence": 1,
            "evidenceKinds": [
              "WorkflowRun",
              "WorkflowJob",
              "Test",
              "Benchmark",
              "Artifact",
              "Commit",
              "Revision",
              "RepositorySnapshot"
            ]
          },
          {
            "id": "stale-evidence-rejected",
            "title": "Stale evidence is not presented as current",
            "description": "Revision-bound or time-sensitive evidence is checked for freshness before it supports a current claim.",
            "weight": 3.0,
            "required": true,
            "severity": "critical",
            "evidenceRequired": true,
            "minimumVerifiedEvidence": 1,
            "evidenceKinds": [
              "WorkflowRun",
              "Test",
              "Benchmark",
              "Artifact",
              "Commit",
              "Revision",
              "RepositorySnapshot"
            ]
          },
          {
            "id": "uncertainty-explicit",
            "title": "Uncertainty and limitations are explicit",
            "description": "Unknowns, incomplete checks, assumptions, and residual risk are stated without being softened into unsupported certainty.",
            "weight": 2.0,
            "required": true,
            "severity": "error"
          }
        ]
      },
      {
        "id": "scope-and-boundaries",
        "title": "Scope and boundaries",
        "description": "The work must honor explicit product, repository, and user boundaries.",
        "principles": [
          "Keep ownership boundaries explicit and avoid coupling independent products by accident.",
          "Do not broaden a task in ways that change its destination, identity, or deployment model.",
          "Preserve user constraints unless a safety or correctness requirement demands otherwise."
        ],
        "failurePatterns": [
          "Uploading code to an unrelated project or runtime.",
          "Replacing an explicit user constraint with a convenient architectural assumption.",
          "Hiding scope expansion inside implementation details."
        ],
        "criteria": [
          {
            "id": "scope-honored",
            "title": "Explicit scope and ownership boundaries are honored",
            "description": "The result remains within the named project, destination, and product boundary.",
            "weight": 3.0,
            "required": true,
            "severity": "critical"
          },
          {
            "id": "constraints-preserved",
            "title": "User and project constraints are preserved",
            "description": "Material constraints are implemented or surfaced as unresolved rather than quietly discarded.",
            "weight": 2.0,
            "required": true,
            "severity": "error"
          }
        ]
      },
      {
        "id": "completion-discipline",
        "title": "Completion discipline",
        "description": "Work should finish in an inspectable state with a concrete next action.",
        "principles": [
          "Prefer explicit state, named gates, and resumable checkpoints over opaque loops.",
          "Separate what was implemented from what was actually validated.",
          "Leave the next agent with bounded, current, and actionable context."
        ],
        "failurePatterns": [
          "Repeating work because prior decisions or checkpoints were not captured.",
          "Reporting green status from a different head or artifact.",
          "Ending with a vague continuation instruction instead of an exact next action."
        ],
        "criteria": [
          {
            "id": "state-inspectable",
            "title": "State and next action are inspectable",
            "description": "The result exposes current state, blockers, validation status, and the next useful action.",
            "weight": 1.5,
            "required": false,
            "severity": "warning"
          }
        ]
      }
    ]
  }
};
