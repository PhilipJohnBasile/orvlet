// Judgment pack "security" (row 2968, specs/judgment-packs.md): converted from an earlier project by the same author (MIT, owner-authored, NOTICE.md).
import type { JudgmentPack } from "../judgment-pack-types.js";

export const SECURITY_PACK: JudgmentPack = {
  "slug": "security",
  "name": "Security Engineering",
  "description": "Threat modeling, authorization, input, secret, supply-chain, observability, and fail-closed recovery standards.",
  "version": "1.0.0",
  "canon": {
    "description": "Security judgment for applications, infrastructure, tools, and autonomous-agent systems. The canon is opt-in per project or work session rather than globally assumed.",
    "passThreshold": 0.9,
    "modules": [
      {
        "id": "threat-model-and-boundaries",
        "title": "Threat model and trust boundaries",
        "description": "Assets, actors, entry points, trust transitions, and privilege boundaries must be explicit enough to review.",
        "principles": [
          "Name the protected assets, likely attackers, trusted components, and external dependencies.",
          "Authenticate identity and separately authorize every privileged action.",
          "Treat model output, network input, files, connectors, and imported state as untrusted until validated."
        ],
        "failurePatterns": [
          "Treating authenticated as authorized.",
          "Allowing an agent or user-controlled identifier to select privileged resources without ownership checks.",
          "Assuming an internal network, tool response, or model-generated value is trustworthy by location alone."
        ],
        "criteria": [
          {
            "id": "threat-model-explicit",
            "title": "Threat model and trust boundaries are explicit",
            "description": "Material assets, actors, entry points, privileges, and trust transitions are identified.",
            "weight": 2.0,
            "required": true,
            "severity": "error"
          },
          {
            "id": "authorization-enforced",
            "title": "Privileged actions enforce authorization",
            "description": "Authorization is checked at the authoritative boundary and exercised by deterministic tests or review evidence.",
            "weight": 3.0,
            "required": true,
            "severity": "critical",
            "allowNotApplicable": true,
            "evidenceRequired": true,
            "minimumVerifiedEvidence": 1,
            "evidenceKinds": [
              "WorkflowRun",
              "WorkflowJob",
              "Test",
              "Artifact",
              "ReviewThread"
            ]
          }
        ]
      },
      {
        "id": "input-secrets-and-data",
        "title": "Input, secrets, and sensitive data",
        "description": "Untrusted input must be bounded and normalized; secrets and private data must be minimized and protected.",
        "principles": [
          "Validate type, shape, size, encoding, path, and ownership before acting on untrusted input.",
          "Keep credentials out of source, prompts, logs, snapshots, error messages, and generated artifacts.",
          "Retain only the data necessary for the declared purpose and lifecycle."
        ],
        "failurePatterns": [
          "Path traversal, command injection, prompt injection, or unsafe deserialization through an unbounded input path.",
          "Persisting tokens, private payloads, source bodies, or arbitrary connector responses without necessity.",
          "Logging secrets or returning sensitive internals in diagnostic output."
        ],
        "criteria": [
          {
            "id": "untrusted-inputs-validated",
            "title": "Untrusted inputs are validated and bounded",
            "description": "Material input paths enforce canonicalization, size/type bounds, and rejection behavior.",
            "weight": 3.0,
            "required": true,
            "severity": "critical",
            "allowNotApplicable": true,
            "evidenceRequired": true,
            "minimumVerifiedEvidence": 1,
            "evidenceKinds": [
              "WorkflowRun",
              "WorkflowJob",
              "Test",
              "Artifact",
              "ReviewThread"
            ]
          },
          {
            "id": "secrets-protected",
            "title": "Secrets are not exposed or unnecessarily retained",
            "description": "Credential handling, redaction, storage, logging, and error paths are checked.",
            "weight": 3.0,
            "required": true,
            "severity": "critical",
            "allowNotApplicable": true,
            "evidenceRequired": true,
            "minimumVerifiedEvidence": 1,
            "evidenceKinds": [
              "WorkflowRun",
              "WorkflowJob",
              "Test",
              "Artifact",
              "ReviewThread"
            ]
          },
          {
            "id": "sensitive-data-minimized",
            "title": "Sensitive data collection and retention are minimized",
            "description": "Stored data is necessary, bounded, purpose-limited, and removable through an explicit lifecycle.",
            "weight": 2.0,
            "required": true,
            "severity": "error"
          }
        ]
      },
      {
        "id": "supply-chain-and-integrity",
        "title": "Supply chain and integrity",
        "description": "Dependencies, executable inputs, imported state, and release artifacts require provenance and integrity review.",
        "principles": [
          "Pin or otherwise constrain executable dependencies and verify their intended source.",
          "Separate integrity from authenticity: a matching hash alone does not identify a trusted publisher.",
          "Treat imported snapshots, plugins, models, prompts, and generated code as supply-chain inputs."
        ],
        "failurePatterns": [
          "Executing mutable or unpinned dependencies without review.",
          "Treating an integrity hash as proof of trusted authorship.",
          "Importing state or artifacts while preserving verification they did not earn locally."
        ],
        "criteria": [
          {
            "id": "dependency-risk-reviewed",
            "title": "Dependency and plugin risk is reviewed",
            "description": "New or changed executable dependencies, plugins, models, and build inputs are inventoried and reviewed.",
            "weight": 2.0,
            "required": true,
            "severity": "error",
            "allowNotApplicable": true,
            "evidenceRequired": true,
            "minimumVerifiedEvidence": 1,
            "evidenceKinds": [
              "WorkflowRun",
              "WorkflowJob",
              "Test",
              "Artifact",
              "ReviewThread"
            ]
          },
          {
            "id": "integrity-and-provenance-checked",
            "title": "Security-relevant artifacts have integrity and provenance checks",
            "description": "The exact artifact or revision is identified and its trusted origin or verification boundary is explicit.",
            "weight": 3.0,
            "required": true,
            "severity": "critical",
            "evidenceRequired": true,
            "minimumVerifiedEvidence": 1,
            "evidenceKinds": [
              "WorkflowRun",
              "WorkflowJob",
              "Test",
              "Artifact",
              "Commit",
              "Revision",
              "RepositorySnapshot",
              "ReviewThread"
            ]
          }
        ]
      },
      {
        "id": "detection-and-recovery",
        "title": "Detection and fail-closed recovery",
        "description": "Security-sensitive failures must be visible, bounded, recoverable, and unable to silently become success.",
        "principles": [
          "Record security-relevant state changes without logging secrets or unnecessary private payloads.",
          "Fail closed when identity, authorization, evidence, integrity, or completeness cannot be established.",
          "Exercise recovery and rollback paths before depending on them during an incident."
        ],
        "failurePatterns": [
          "Swallowing authorization, integrity, or audit failures and returning success.",
          "A recovery procedure that has never been verified on the exact stored format.",
          "An audit trail that can be modified or deleted through the same model-facing interface it records."
        ],
        "criteria": [
          {
            "id": "security-events-observable",
            "title": "Security-relevant actions and failures are inspectable",
            "description": "Operators can identify material authorization, integrity, ingestion, and recovery events without exposing secrets.",
            "weight": 2.0,
            "required": true,
            "severity": "error",
            "allowNotApplicable": true,
            "evidenceRequired": true,
            "minimumVerifiedEvidence": 1,
            "evidenceKinds": [
              "WorkflowRun",
              "WorkflowJob",
              "Test",
              "Artifact",
              "ReviewThread"
            ]
          },
          {
            "id": "recovery-fails-closed",
            "title": "Failure and recovery paths preserve security boundaries",
            "description": "Missing, corrupt, stale, unauthorized, or unverifiable state is rejected and recovery is deterministically exercised.",
            "weight": 3.0,
            "required": true,
            "severity": "critical",
            "evidenceRequired": true,
            "minimumVerifiedEvidence": 1,
            "evidenceKinds": [
              "WorkflowRun",
              "WorkflowJob",
              "Test",
              "Artifact",
              "ReviewThread"
            ]
          }
        ]
      }
    ]
  }
};
