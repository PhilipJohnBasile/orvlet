// Judgment pack "fullstack" (row 2968, specs/judgment-packs.md): converted from an earlier project by the same author (MIT, owner-authored, NOTICE.md).
import type { JudgmentPack } from "../judgment-pack-types.js";

export const FULLSTACK_PACK: JudgmentPack = {
  "slug": "fullstack",
  "name": "Fullstack Engineering",
  "description": "Architecture, correctness, security, maintainability, and operability standards.",
  "version": "1.0.0",
  "canon": {
    "description": "Engineering judgment for production application work across frontend, backend, data, integration, testing, and operations.",
    "passThreshold": 0.85,
    "modules": [
      {
        "id": "architecture",
        "title": "Architecture and change design",
        "description": "",
        "principles": [
          "Make state, ownership, interfaces, and failure behavior explicit.",
          "Prefer the smallest coherent change that preserves extension points and observability.",
          "Avoid hidden global state and accidental coupling across product boundaries."
        ],
        "failurePatterns": [
          "A patch that works only through undocumented ordering or shared mutable state.",
          "A new abstraction with no clear owner, lifecycle, or failure contract.",
          "Changing public behavior without migration or compatibility analysis."
        ],
        "criteria": [
          {
            "id": "architecture-coherent",
            "title": "Architecture and ownership remain coherent",
            "description": "The change has explicit responsibilities, interfaces, state ownership, and failure behavior.",
            "weight": 2.0,
            "required": true,
            "severity": "error"
          },
          {
            "id": "compatibility-considered",
            "title": "Compatibility and migration effects are considered",
            "description": "Public behavior, stored data, configuration, and integrations are reviewed for breakage.",
            "weight": 1.5,
            "required": false,
            "severity": "warning",
            "allowNotApplicable": true
          }
        ]
      },
      {
        "id": "correctness-and-testing",
        "title": "Correctness and testing",
        "description": "",
        "principles": [
          "Test behavior and failure paths, not only implementation details.",
          "Bind test receipts to the exact revision being evaluated.",
          "Treat skipped, inaccessible, or stale tests as incomplete evidence."
        ],
        "failurePatterns": [
          "Tests pass on an older commit while the current head is described as validated.",
          "Only the happy path is exercised.",
          "A mocked test proves the mock rather than the integration contract."
        ],
        "criteria": [
          {
            "id": "behavior-validated",
            "title": "Required behavior is validated on the exact subject",
            "description": "Relevant tests or deterministic checks pass against the exact evaluated revision or artifact.",
            "weight": 3.0,
            "required": true,
            "severity": "critical",
            "evidenceRequired": true,
            "minimumVerifiedEvidence": 1,
            "evidenceKinds": [
              "WorkflowRun",
              "WorkflowJob",
              "Test",
              "Artifact"
            ]
          },
          {
            "id": "failure-paths-covered",
            "title": "Important failure and recovery paths are covered",
            "description": "Tests or deterministic checks cover the material ways the change can fail or recover.",
            "weight": 2.0,
            "required": true,
            "severity": "error",
            "evidenceRequired": true,
            "minimumVerifiedEvidence": 1,
            "evidenceKinds": [
              "WorkflowRun",
              "WorkflowJob",
              "Test",
              "Artifact"
            ]
          }
        ]
      },
      {
        "id": "security-and-privacy",
        "title": "Security and privacy",
        "description": "",
        "principles": [
          "Validate authorization, trust boundaries, input handling, and secret exposure.",
          "Fail closed when evidence, identity, or integrity cannot be established.",
          "Minimize retained sensitive data and avoid logging secrets or arbitrary payloads."
        ],
        "failurePatterns": [
          "Treating authenticated as authorized.",
          "Allowing a model-authored assertion to self-promote into trusted evidence.",
          "Persisting tokens, credentials, or unnecessary private content."
        ],
        "criteria": [
          {
            "id": "security-boundaries-reviewed",
            "title": "Security and privacy boundaries are reviewed",
            "description": "Authorization, input, secret, provenance, and data-retention effects were checked.",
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
      },
      {
        "id": "maintainability-and-operations",
        "title": "Maintainability and operations",
        "description": "",
        "principles": [
          "Prefer readable, typed, bounded, and diagnosable behavior.",
          "Document operational assumptions, configuration, recovery, and ownership.",
          "Add observability where failure would otherwise be silent or expensive to reconstruct."
        ],
        "failurePatterns": [
          "Swallowed exceptions or generic success responses after partial failure.",
          "A feature with no way to inspect current state or recover durable data.",
          "Documentation that describes intended behavior rather than the implemented contract."
        ],
        "criteria": [
          {
            "id": "maintainability-acceptable",
            "title": "The implementation is maintainable and bounded",
            "description": "The change is understandable, avoids unnecessary coupling, and has bounded resource behavior.",
            "weight": 1.5,
            "required": true,
            "severity": "error"
          },
          {
            "id": "operations-documented",
            "title": "Operation, inspection, and recovery are documented",
            "description": "Users and operators can run, inspect, troubleshoot, and recover the feature.",
            "weight": 1.0,
            "required": false,
            "severity": "warning",
            "allowNotApplicable": true
          },
          {
            "id": "accessibility-considered",
            "title": "Accessibility is considered where user interfaces change",
            "description": "Keyboard, semantics, contrast, focus, and assistive-technology behavior are reviewed.",
            "weight": 1.0,
            "required": false,
            "severity": "warning",
            "allowNotApplicable": true
          }
        ]
      }
    ]
  }
};
