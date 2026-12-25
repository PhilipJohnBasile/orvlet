# Remote Files real-service acceptance

The S3 and FTP protocol adapters also need acceptance against independently running services. The
hand-written in-test protocol servers remain useful for deterministic hostile-response coverage,
but they do not qualify interoperability with S3 implementations or FTP daemons.

`tests/remote-files-real-services.row-1159.test.ts` runs the production
`RemoteFilesService` through browse, recursive upload, download and sync. It is opt-in and uses only
an explicitly configured endpoint. Each run creates a UUID-named directory and removes only that
directory; it never lists or deletes a bucket or FTP account root as cleanup.

## S3-compatible service

Set `ORVLET_TEST_REAL_S3_URL`, `ORVLET_TEST_REAL_S3_BUCKET`,
`ORVLET_TEST_REAL_S3_ACCESS_KEY_ID` and `ORVLET_TEST_REAL_S3_SECRET_ACCESS_KEY`. Use a disposable
bucket on a local MinIO server or a dedicated test service. `ORVLET_TEST_REAL_S3_REGION` is optional
and defaults to `us-east-1`. Do not point the test at production data. The test must pass before
claiming real-service S3 interoperability.

## FTP daemon

Set `ORVLET_TEST_REAL_FTP_HOST` to a loopback or private-network daemon. `ORVLET_TEST_REAL_FTP_PORT`
defaults to `21`; `ORVLET_TEST_REAL_FTP_USERNAME` and `ORVLET_TEST_REAL_FTP_PASSWORD` are optional
for anonymous or local test accounts. FTP is plaintext and the production client rejects public
addresses. The daemon account must have permission to create and remove one unique child directory.
The test must pass before claiming real-daemon FTP interoperability.

Run with:

```sh
pnpm exec tsx --test tests/remote-files-real-services.row-1159.test.ts
```

When endpoint settings are absent, the two cases are reported as skipped; a skip is not acceptance
evidence. Do not install or download a service as part of this test.
