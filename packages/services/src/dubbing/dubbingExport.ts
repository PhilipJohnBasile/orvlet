/** Writes a rendered dubbing project to a folder (specs/timed-dialogue-dubbing.md, "Export"). */
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildSrt } from "@orvlet/shared/dubbing-project";
import type { DubbingRenderResult } from "./dubbingService.js";

export interface DubbingExportFiles {
  readonly project: string;
  readonly mix: string;
  readonly transcript: string;
  readonly srt: string;
  readonly report: string;
  readonly segments: readonly string[];
}

async function writeAtomic(path: string, data: string | Uint8Array): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, data);
  await rename(temporary, path);
}

/** Every file is written to a temporary name and renamed; the report is written last. */
export async function exportDubbingProject(directory: string, result: DubbingRenderResult): Promise<DubbingExportFiles> {
  await mkdir(join(directory, "segments"), { recursive: true });
  const segments: string[] = [];
  for (const [id, wav] of result.segmentWavs) {
    const path = join(directory, "segments", `${id}.wav`);
    await writeAtomic(path, wav);
    segments.push(path);
  }
  const files = {
    project: join(directory, "project.json"),
    mix: join(directory, "dub.wav"),
    transcript: join(directory, "transcript.json"),
    srt: join(directory, "transcript.srt"),
    report: join(directory, "report.json"),
  };
  await writeAtomic(files.project, `${JSON.stringify(result.project, null, 2)}\n`);
  await writeAtomic(files.mix, result.mixWav);
  await writeAtomic(
    files.transcript,
    `${JSON.stringify({ version: 1, projectId: result.project.id, segments: result.rendered }, null, 2)}\n`,
  );
  await writeAtomic(files.srt, buildSrt(result.project, result.rendered));
  await writeAtomic(
    files.report,
    `${JSON.stringify(
      {
        version: 1,
        projectId: result.project.id,
        mix: result.mix,
        fit: {
          natural: result.rendered.filter((entry) => entry.fit === "natural").length,
          sped_up: result.rendered.filter((entry) => entry.fit === "sped_up").length,
          overflow: result.rendered.filter((entry) => entry.fit === "overflow").length,
        },
        synthesizedSegmentIds: result.synthesizedSegmentIds,
        reusedSegmentIds: result.reusedSegmentIds,
        synthesisCalls: result.synthesisCalls,
        limits: [
          "Background mode duck attenuates the original mix; it does not separate or remove the original speech.",
          "No lip synchronization is performed or claimed.",
        ],
      },
      null,
      2,
    )}\n`,
  );
  return { ...files, segments };
}
