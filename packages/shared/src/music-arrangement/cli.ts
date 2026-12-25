// Run with: pnpm exec tsx packages/shared/src/music-arrangement/cli.ts <command> ...
//   export <arrangement.json> <outDir>   validate, render with the notation synthesiser, write the bundle
//   open <bundleDir>                     verify hashes, print a summary as JSON
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { exportBundle, openBundle, validateArrangement } from "./index.js";

async function walk(dir: string, base = dir, out = new Map<string, Uint8Array>()): Promise<Map<string, Uint8Array>> {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) await walk(p, base, out);
    else out.set(relative(base, p).split("\\").join("/"), new Uint8Array(await readFile(p)));
  }
  return out;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, a, b] = argv;
  if (cmd === "export" && a && b) {
    const v = validateArrangement(JSON.parse(await readFile(a, "utf8")));
    if (!v.ok) { console.error(JSON.stringify({ ok: false, issues: v.issues })); return 2; }
    const r = await exportBundle(v.arrangement);
    if (!r.ok) { console.error(JSON.stringify({ ok: false, refusal: r.refusal })); return 3; }
    for (const f of r.files) {
      const p = join(b, f.name);
      await mkdir(dirname(p), { recursive: true });
      await writeFile(p, f.bytes);
    }
    console.log(JSON.stringify({ ok: true, files: r.files.map((f) => f.name), provenance: r.provenance }));
    return 0;
  }
  if (cmd === "open" && a) {
    const r = await openBundle(await walk(a));
    if (!r.ok) { console.error(JSON.stringify({ ok: false, problems: r.problems })); return 4; }
    console.log(JSON.stringify({ ok: true, title: r.arrangement.title, sections: r.arrangement.sections.map((s) => s.name), provenance: r.provenance, audio: r.audio, midi: { bpm: r.midi.bpm, tracks: r.midi.tracks.length, lyrics: r.midi.lyrics.length } }));
    return 0;
  }
  console.error("usage: cli.ts export <arrangement.json> <outDir> | open <bundleDir>");
  return 1;
}

process.exitCode = await main(process.argv.slice(2));
