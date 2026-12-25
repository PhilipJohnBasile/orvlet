---
id: council-r6-seat1-governance-and-exports-repair
type: verification-plan
status: active
title: Round 6 Seat 1 Governance and Export Repair
references:
  - standalone-desktop
  - council-r5-track5-production-build-and-regression-sweep
tags:
  - council-r6
  - pure-cpu
  - package-exports
---

# Round 6 Seat 1 governance and export repair

Package manifests own the public entrypoints. Remove the entries for the deleted endpoint and OAuth icon modules. Existing settings compatibility remains in the settings schema.

The release notes catalog must include the desktop version with entries backed by shipped changes. The public export classifier must explicitly exclude development prototypes under the top-level tools directory. Unknown roots still fail closed.

English governance grants exemptions only to reviewed, present fixtures and recognizes immutable migration sources separately from runtime batch writing. Vendor identity governance rejects retired branding in product copy and retains only documented, scoped exceptions for interoperability, tests and historical references.

These repairs require no user-data migration or new runtime state. Verify the export audit and governance suites on CPU along with lint, architecture and spec validation.
