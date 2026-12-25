// Built-in FASTA sequence operations for scientific workflows (specs/science-workflows-row1488.md,
// "Tools"). Deterministic and pure: the same input always gives byte-identical JSON.

export interface FastaRecord {
  id: string;
  description: string;
  sequence: string;
}

export class SequenceError extends Error {}

const MAX_SEQUENCE_CHARS = 50_000_000;

/** Parses FASTA text: `>` header lines, sequence lines joined, whitespace removed, upper-cased. */
export function parseFasta(text: string): FastaRecord[] {
  const records: FastaRecord[] = [];
  let current: FastaRecord | null = null;
  let total = 0;
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line || line.startsWith(";")) continue;
    if (line.startsWith(">")) {
      const header = line.slice(1).trim();
      const space = header.search(/\s/u);
      current = { id: space < 0 ? header : header.slice(0, space), description: space < 0 ? "" : header.slice(space + 1).trim(), sequence: "" };
      records.push(current);
      continue;
    }
    if (!current) throw new SequenceError("The FASTA file has sequence data before its first > header.");
    const residues = line.replace(/\s+/gu, "").toUpperCase();
    if (!/^[A-Z*-]+$/u.test(residues)) throw new SequenceError(`Record ${current.id} has characters that are not residues.`);
    total += residues.length;
    if (total > MAX_SEQUENCE_CHARS) throw new SequenceError("The FASTA file is larger than 50 million residues.");
    current.sequence += residues;
  }
  if (records.length === 0) throw new SequenceError("The FASTA file has no records.");
  return records;
}

const COMPLEMENT: Record<string, string> = { A: "T", T: "A", G: "C", C: "G", U: "A", N: "N", R: "Y", Y: "R", S: "S", W: "W", K: "M", M: "K", B: "V", V: "B", D: "H", H: "D", "-": "-" };

export function reverseComplement(sequence: string): string {
  let out = "";
  for (let index = sequence.length - 1; index >= 0; index -= 1) {
    const base = sequence[index]!;
    const complement = COMPLEMENT[base];
    if (!complement) throw new SequenceError(`"${base}" is not a nucleotide.`);
    out += complement;
  }
  return out;
}

/** G+C over A, C, G, T/U (ambiguous bases are not counted), rounded to 12 decimals. */
export function gcContent(sequence: string): { gc: number; length: number; counted: number } {
  let gc = 0;
  let counted = 0;
  for (const base of sequence) {
    if (base === "G" || base === "C") {
      gc += 1;
      counted += 1;
    } else if (base === "A" || base === "T" || base === "U") counted += 1;
  }
  return { gc: counted === 0 ? 0 : Math.round((gc / counted) * 1e12) / 1e12, length: sequence.length, counted };
}

const BASES = "TCAG";
const AMINO = "FFLLSSSSYY**CC*WLLLLPPPPHHQQRRRRIIIMTTTTNNKKSSRRVVVVAAAADDEEGGGG";

/** Translation with the standard genetic code (NCBI table 1), frame 1; `X` for incomplete or ambiguous codons. */
export function translate(sequence: string): string {
  const dna = sequence.replace(/U/gu, "T");
  let protein = "";
  for (let index = 0; index + 3 <= dna.length; index += 3) {
    const codon = dna.slice(index, index + 3);
    const [a, b, c] = [...codon].map((base) => BASES.indexOf(base));
    protein += a! < 0 || b! < 0 || c! < 0 ? "X" : AMINO[a! * 16 + b! * 4 + c!]!;
  }
  return protein;
}

/** k-mer counts, sorted by k-mer, skipping windows with gaps or ambiguous bases. */
export function kmerCounts(sequence: string, k: number): Array<[string, number]> {
  if (!Number.isInteger(k) || k < 1 || k > 12) throw new SequenceError("k must be a whole number from 1 to 12.");
  const counts = new Map<string, number>();
  for (let index = 0; index + k <= sequence.length; index += 1) {
    const kmer = sequence.slice(index, index + k);
    if (!/^[ACGTU]+$/u.test(kmer)) continue;
    counts.set(kmer, (counts.get(kmer) ?? 0) + 1);
  }
  return [...counts].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
}

export type SequenceOperation = "gc-content" | "reverse-complement" | "translate" | "kmers";

/** The JSON a sequence step writes, with keys in a fixed order. */
export function runSequenceOperation(operation: SequenceOperation, fasta: string, k = 3): string {
  const records = parseFasta(fasta);
  const out = records.map((record) => {
    const base = { id: record.id, length: record.sequence.length };
    switch (operation) {
      case "gc-content":
        return { ...base, gc: gcContent(record.sequence).gc };
      case "reverse-complement":
        return { ...base, reverseComplement: reverseComplement(record.sequence) };
      case "translate":
        return { ...base, protein: translate(record.sequence) };
      case "kmers":
        return { ...base, k, kmers: Object.fromEntries(kmerCounts(record.sequence, k)) };
    }
  });
  return `${JSON.stringify({ operation, records: out }, null, 2)}\n`;
}
