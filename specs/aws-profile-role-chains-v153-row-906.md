# AWS profile role chains

## Purpose

A user-selected Bedrock provider may use a named AWS shared profile whose credentials are obtained by assuming one or more IAM roles through `source_profile`. The Local Host resolves that chain only while it resolves the selected provider's AWS credential source. No AWS identity is inferred from an environment profile name, metadata endpoint, app account, or prior provider request.

## Resolution

- Read `role_arn` and `source_profile` from the selected profile in the AWS shared config. Recursively resolve the source profile using the already supported profile modes: static shared-file keys, IAM Identity Center SSO, or `credential_process`.
- For each role, send one AWS STS Query API `AssumeRole` request using the resolved source credentials, SigV4, HTTPS and the regional STS endpoint. Select the endpoint region from the role profile's `region`, then `AWS_REGION`, then `AWS_DEFAULT_REGION`, then the Bedrock provider's configured region, then `us-east-1`. Use the AWS China DNS suffix for the `aws-cn` partition; support the `aws` and `aws-us-gov` partitions as well.
- Pass `role_session_name`, `duration_seconds` and `external_id` only when the profile defines them. Without `role_session_name`, use the product-neutral value `orvlet`; do not add workspace, task, user or device identifiers.
- A source profile may itself assume another role. Refuse repeated profile names and chains deeper than 10 profiles before making an STS request.
- `duration_seconds` must be from 900 to 43,200 for long-term source keys and from 900 to 3,600 when the source credentials are temporary, as required by AWS role chaining. If omitted, let STS apply its 3,600-second default.

## Boundaries and failure behavior

- This path is opt-in: it runs only when a selected provider names the AWS profile. It does not discover profiles or make STS calls during startup or settings display.
- Do not inspect EC2 or ECS metadata, resolve `credential_source`, use web-identity token files, prompt for MFA, or launch a browser login. Those profile modes fail with an actionable local error before Bedrock is contacted.
- STS redirects are refused. Requests have a 15-second timeout. Response bodies are bounded to 64 KiB; non-success responses and malformed credential responses fail closed without including request secrets or response body text in errors.
- Temporary role credentials remain in the Local Host's existing in-memory per-provider cache and inherit its refresh-on-expiration and explicit refresh-on-provider-rejection behavior. They are not persisted in provider settings, logged, or sent to the renderer.
- A role-resolution failure prevents the Bedrock request from being sent. The model adapter receives only the temporary credentials it needs to sign the subsequent Bedrock request.

## Verification

- `tests/aws-role-assumption-v153-row-906.test.ts` exercises the STS request, SigV4 scope, response parsing, role-chain duration guard, and loopback-only endpoint override with synthetic credentials.
- `tests/aws-profile-role-chain-v153-row-906.test.ts` exercises shared-profile resolution, a signed loopback STS exchange and cycle rejection using an isolated home directory.
- `tests/cloud-provider-requests.test.ts` exercises the Host → role profile → STS → signed Bedrock Converse request path against local fake servers.
- These tests provide local protocol and workflow evidence only. They do not prove account permissions or a successful request to a real AWS STS or Bedrock endpoint.
