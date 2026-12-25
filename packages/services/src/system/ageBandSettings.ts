// Settings → Privacy & network → Age band (specs/age-band-row1530.md): the Host reads and writes
// this Mac's self-declared age band file for the renderer. Every read re-reads the file, so a
// declare/correct/delete applies to the next gate decision in every process. No network here.
import {
  ageBandView,
  evaluateAgeSensitiveGate,
  type AgeBand,
  type AgeBandView,
  type AgeGateResult,
} from "@orvlet/shared/age-band";
import {
  ageBandHome,
  deleteAgeBandDeclaration,
  readAgeBandFile,
  writeAgeBandDeclaration,
} from "@orvlet/shared/age-band-node";

export function createAgeBandAccess(options: { env?: NodeJS.ProcessEnv } = {}) {
  const env = options.env ?? process.env;
  const home = () => ageBandHome(env);
  return {
    async get(): Promise<AgeBandView> {
      return ageBandView(await readAgeBandFile(home()));
    },
    async declare(band: AgeBand): Promise<AgeBandView> {
      return ageBandView(await writeAgeBandDeclaration(band, new Date().toISOString(), home()));
    },
    async remove(): Promise<AgeBandView> {
      return ageBandView(await deleteAgeBandDeclaration(home()));
    },
    /** The named age-sensitive gate consumer, always over a fresh read of the file. */
    async gate(minimumBand: AgeBand): Promise<AgeGateResult> {
      return evaluateAgeSensitiveGate(await readAgeBandFile(home()), minimumBand);
    },
  };
}
