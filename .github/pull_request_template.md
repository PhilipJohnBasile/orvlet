## Summary

<!-- What changes for the user, and why. -->

Closes #<!-- issue number -->

## Verification

<!-- How you checked the result against the issue's "Done when": the command, the model or the steps in the app. -->

## Specification

<!-- Link the spec in specs/ you updated before changing behavior, or say why none applies. -->

## Checklist

- [ ] The relevant spec was updated first (or this change does not alter behavior).
- [ ] `bash scripts/validate-integration.sh` was run locally; the summary is below.
- [ ] Targeted tests cover the changed behavior.
- [ ] No telemetry, analytics, crash upload, background or hidden network requests were added; any new network operation is explicit, user-initiated and specified.
- [ ] Approvals, Full access confirmation, the command sandbox, folder trust and credential storage are unchanged or strengthened.
- [ ] New interface text, errors, comments and docs are in English.
- [ ] Licenses and notices are intact; `node scripts/licenses.mjs check` passes after dependency changes.
- [ ] No API keys, tokens or personal data in code, tests, fixtures or this description.

## Validation

<!-- Paste the validate-integration.sh START/END lines. -->

```text

```

## Not verified

<!-- List checks you did not run: real Electron launch, real model, packaged offline startup, remote workspaces. -->
