# Node.js 26.12.0 distribution checksums

Evidence for the pins in `packages/server/src/remote/remoteNodeRuntimeManifest.ts`
(`specs/ssh-remote-workspaces.md`, "Node.js runtime on demand").

- `SHASUMS256.txt` and `SHASUMS256.txt.sig`: copied unchanged from
  `https://nodejs.org/dist/v26.12.0/` on 2026-10-24.
- `nodejs-release-keys.kbx`: the active Node.js release keyring, copied unchanged from
  `https://raw.githubusercontent.com/nodejs/release-keys/main/gpg-only-active-keys/pubring.kbx`
  on 2026-10-24 (SHA-256 `140f2ad5260fd62773b6243ce8e1d3009645d558f121b8262c55e383dc285932`).

`node scripts/pin-remote-node-runtimes.mjs verify` checks the signature with `gpgv` (offline) and
that every archive SHA-256 in the manifest equals the signed file's line.
