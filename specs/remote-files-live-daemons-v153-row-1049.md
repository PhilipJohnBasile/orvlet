# Remote Files real-daemon acceptance

Row 1049 has working S3 and FTP protocol adapters and fixture-server behavior tests. Those tests
verify Orvlet's request construction and hostile-server handling, but they do not establish
interoperability with an independently implemented service. This focused acceptance gate adds a
real local MinIO server and a real local `vsftpd` server to the evidence.

## Ownership and boundaries

- `RemoteFilesService` remains the single owner of endpoint, session, and transfer state. The test
  drives its public calls for connect, listing, directory creation, transfer, rename, and delete;
  it does not construct parallel filesystem adapters for product operations.
- MinIO and `vsftpd` are started only when their binaries are already installed. The tests never
  download or install software and never contact a hosted S3 or FTP service.
- Both daemons bind to `127.0.0.1`. S3 uses a fresh temporary data directory, a unique bucket,
  and random per-run test credentials. FTP permits anonymous access only, with a scratch root and
  a writable subdirectory. All daemon processes and scratch directories are removed in `finally`
  cleanup.
- A normal focused run explicitly skips the test for a missing binary. Strict acceptance mode
  fails when either binary is missing, so a skipped test cannot count as a daemon pass.

## S3 workflow

The test creates an isolated bucket through a signed `CreateBucket` request, then connects through
`RemoteFilesService` and performs directory creation, upload, listing, rename, download, and
delete against MinIO. MinIO itself verifies every request signature. No operation under test calls
the in-test S3 fixture.

## FTP workflow

The test starts a local anonymous-only `vsftpd` daemon and connects through `RemoteFilesService`.
It lists the daemon root, creates a directory in the writable fixture area, uploads a file,
replaces it through the transfer queue, renames it, downloads and byte-compares it, then deletes
the remote entry. The FTP daemon owns only the scratch root for this run.

## Acceptance command

From the repository root, run:

```sh
ORVLET_REQUIRE_REMOTE_FILES_DAEMONS=1 pnpm exec tsx --test tests/remote-files-live-daemons-v153-row-1049.test.ts
```

The strict environment setting changes missing-daemon skips into failures. A passing command with
both tests reported as executed is evidence for local MinIO and `vsftpd` interoperability only; it
does not claim acceptance against AWS or arbitrary FTP servers.
