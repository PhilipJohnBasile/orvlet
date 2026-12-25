import { getOrvletCopy, type SupportedLocale, type UiLocale } from "@orvlet/i18n";

export function formatCliHelp(
  version: string,
  locale?: UiLocale,
  detectedLocale?: SupportedLocale,
): string {
  const extra = [
    "  instructions audit   Review local project instructions and skills (instructions --help).",
    "  instructions trim    Propose removing content from instruction files that the project already shows (instructions --help).",
    "  memory               Export, verify, import and undo sealed project memory snapshots (memory --help).",
    "  transcript audit     Review a stored stream-json transcript for known agent failure modes (transcript --help).",
    "  sound                Generate, place and export timed sound effects and ambience (sound --help).",
    "  speak                Stream a chat reply and read it aloud through the local engine (speak --help).",
    "  speech               Local Kokoro speech, SenseVoice transcription, consented voice profiles and designed voices (speech --help).",
    "  claim                Preregister benchmark claims or validate and render claim capsules (claim --help).",
    "  storage guard        Check external-volume cache containment or emit POSIX cache-pinning exports (storage --help).",
    "  review --staged      Check a Git diff offline, or add --local-model <id> --base-url <loopback-url>.",
    "  review hook          Preview, install or remove an optional pre-commit check (review hook --help).",
    "  doctor macos-floor   Audit native Swift Package.swift deployment floors and availability guards (doctor macos-floor --help).",
    "  doctor msl-audit     Audit .metal shaders for macOS 27 LibraryLoad safety and threadgroup limits (doctor msl-audit --help).",
    "  model                Inspect local model manifests against Wave A3/A4 admission registries (model inspect-manifest --help).",
    "  opera check          Run the sub-millisecond Opera candidate diff/action verification gate (opera check --help).",
    "  council              Build a deterministic read-only Seatbelt (.sb) council sandbox profile (council sandbox-profile --help).",
    "  launch               Print the environment and command line for a coding harness against a local model (launch --help).",
    "  bench                Compare prefill, decode and memory across the local engines on this Mac (bench compare --help).",
    "  gallery              Verify and pull a signed OCI model gallery under your policy (gallery --help).",
    "  paper                Check, build and review a multi-file LaTeX paper (paper --help).",
    "  video                Multi-shot video and audio projects with consented references (video --help).",
  ].join("\n");
  return `${getOrvletCopy(locale, detectedLocale).cli.help(version)}\n${extra}\n`;
}
