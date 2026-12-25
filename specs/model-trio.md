# Fast, deep and comparison model trio (ledger row 2616)

One action in Settings → Model library → Browse, **Set up all three**, prepares three local roles on the
Orvlet Engine. Each role has a recommended build and quantization and is selectable per task as an agent
profile (`specs/agent-profiles.md`). It reuses the Library's download path, the Orvlet Engine provider
template and Markdown agent profiles; no new provider, store or network path is added.

| Role | Profile | Build (Hugging Face) | Quant | Licence | Min memory |
| --- | --- | --- | --- | --- | --- |
| Fast | `custom:Fast` | `RecursiveSI/flint-int4` | MLX int4 | Apache-2.0 | 48 GB |
| Deep | `custom:Deep` | `mlx-community/Qwen3.8-Flash-Next-4bit` | MLX 4-bit (about 111.5 GB) | Qwen licence | 128 GB |
| Comparison | `custom:Comparison` | `Nanbeige/Nanbeige4.3-33B-4bit` | MLX 4-bit (about 17 GB) | Apache-2.0 | 32 GB |

Sizes are third-party figures; the engine checks real free space when a download starts. The Deep build
is plain decode: the `qwen4_exp` MTP head is separate work (rows 2013, 2296).

## Behaviour

`planModelTrio` (`packages/shared/src/model-trio.ts`) is pure. Per role: `ready` when the Library already
lists the build (`orvlet/<owner>--<repo>`), `downloading` when a download is queued, running or paused,
`unavailable` when this Mac's memory is below the role's minimum or unreadable (fails closed), else
`missing`.

Each role has an **Include** checkbox (on by default; disabled while it is `unavailable` or `downloading`); the action covers included roles only, so a very large build can be left out.

The action, in order: (1) starts a download for every `missing` role (typed `startOrvletEngineDownload`,
the Library's licence, resume and checksum rules unchanged); (2) for every `ready` role, adds the engine
model to an Orvlet Engine provider (creating one when none exists) and writes the user profile with that
model selected. A profile that already exists is left unchanged. Running it again after a download
finishes completes the remaining roles. Nothing is overwritten, deleted or sent anywhere.

## Executed

- `pnpm exec tsx --test packages/shared/test/model-trio.test.ts` (4 tests: roles, plan states, memory
  gate fail-closed, profile and download request shapes).

## Not run

- Real isolated-app run where each role answers a coding prompt (see the row receipt for what was run).
- A real Hub download of the Nanbeige repository id above: the id follows the Models-folder name on this
  Mac's drive; the download fails with the Library's typed error if the Hub has no such repository.
