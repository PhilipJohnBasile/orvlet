// Regional identifier detectors (specs/privacy-filter.md, "Regional presets", row 2588). Each
// format is only accepted when it has a checksum or a shape that is unlikely in code. Formats that
// are just a run of digits also need their name nearby, because a bare id, timestamp or hash must
// never be redacted.
import type { PrivacyFilterBuiltinCategory, PrivacyFilterCategory } from "./categories.js";

/** The span shape of the privacy filter; kept here so this file does not import detectors.ts back. */
interface RegionalDetection {
  start: number;
  end: number;
  category: PrivacyFilterCategory;
  value: string;
}

function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let digit = digits.charCodeAt(index) - 48;
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}

// ── regional identifier formats (specs/privacy-filter.md, "Regional presets") ──
// Each format is only accepted when it has a checksum or a shape that is unlikely in code. Formats
// that are just a run of digits also need their name nearby, because a bare id, timestamp or hash
// must never be redacted.

/** True when one of `names` appears in the 32 characters before `index` (a label such as "SIN:"). */
function labelledNear(text: string, index: number, names: RegExp): boolean {
  return names.test(text.slice(Math.max(0, index - 32), index));
}

const UK_NINO = /(?<![A-Za-z0-9])(?!BG|GB|NK|KN|TN|NT|ZZ)[ABCEGHJ-PRSTW-Z]{2}\s?\d{2}\s?\d{2}\s?\d{2}\s?[A-D](?![A-Za-z0-9])/gu;

function findUkNinos(text: string, out: RegionalDetection[]): void {
  for (const match of text.matchAll(UK_NINO)) {
    out.push({ start: match.index!, end: match.index! + match[0].length, category: "uk_nino", value: match[0] });
  }
}

/** NHS number: 10 digits (usually 3-3-4); the last digit is a modulus-11 check digit. */
function nhsValid(digits: string): boolean {
  let sum = 0;
  for (let index = 0; index < 9; index += 1) sum += Number(digits[index]) * (10 - index);
  let check = 11 - (sum % 11);
  if (check === 11) check = 0;
  if (check === 10) return false;
  return check === Number(digits[9]);
}

const UK_NHS_FORMATTED = /(?<![\w.-])\d{3}[ -]\d{3}[ -]\d{4}(?![\w-]|\.\d)/gu;
const UK_NHS_BARE = /(?<![\w.-])\d{10}(?![\w-]|\.\d)/gu;

function findUkNhs(text: string, out: RegionalDetection[]): void {
  // Three-three-four is also an invalid phone shape, so only a labelled NHS number is accepted.
  for (const match of text.matchAll(UK_NHS_FORMATTED)) {
    if (labelledNear(text, match.index!, /\bnhs\b/iu) && nhsValid(match[0].replace(/\D/g, ""))) {
      out.push({ start: match.index!, end: match.index! + match[0].length, category: "uk_nhs", value: match[0] });
    }
  }
  for (const match of text.matchAll(UK_NHS_BARE)) {
    if (labelledNear(text, match.index!, /\bnhs\b/iu) && nhsValid(match[0])) {
      out.push({ start: match.index!, end: match.index! + match[0].length, category: "uk_nhs", value: match[0] });
    }
  }
}

/** Canadian SIN: three groups of three digits with a Luhn check digit. */
const CA_SIN_FORMATTED = /(?<![\w.-])\d{3}[ -]\d{3}[ -]\d{3}(?![\w-]|\.\d)/gu;
const CA_SIN_BARE = /(?<![\w.-])\d{9}(?![\w-]|\.\d)/gu;

function findCaSins(text: string, out: RegionalDetection[]): void {
  for (const match of text.matchAll(CA_SIN_FORMATTED)) {
    const digits = match[0].replace(/\D/g, "");
    if (luhnValid(digits)) {
      out.push({ start: match.index!, end: match.index! + match[0].length, category: "ca_sin", value: match[0] });
    }
  }
  for (const match of text.matchAll(CA_SIN_BARE)) {
    if (labelledNear(text, match.index!, /\bsin\b|social insurance/iu) && luhnValid(match[0])) {
      out.push({ start: match.index!, end: match.index! + match[0].length, category: "ca_sin", value: match[0] });
    }
  }
}

/** Australian TFN: 8 or 9 digits with the ATO's weighted modulus-11 check. */
function tfnValid(digits: string): boolean {
  const nine = digits.padStart(9, "0");
  const weights = [1, 4, 3, 7, 5, 8, 6, 9, 10];
  let sum = 0;
  for (let index = 0; index < 9; index += 1) sum += Number(nine[index]) * weights[index]!;
  return sum % 11 === 0;
}

const AU_TFN_FORMATTED = /(?<![\w.-])\d{3}[ -]\d{3}[ -]\d{2,3}(?![\w-]|\.\d)/gu;
const AU_TFN_BARE = /(?<![\w.-])\d{8,9}(?![\w-]|\.\d)/gu;

function findAuTfns(text: string, out: RegionalDetection[]): void {
  for (const match of text.matchAll(AU_TFN_FORMATTED)) {
    if (tfnValid(match[0].replace(/\D/g, ""))) {
      out.push({ start: match.index!, end: match.index! + match[0].length, category: "au_tfn", value: match[0] });
    }
  }
  for (const match of text.matchAll(AU_TFN_BARE)) {
    if (labelledNear(text, match.index!, /\btfn\b|tax file/iu) && tfnValid(match[0])) {
      out.push({ start: match.index!, end: match.index! + match[0].length, category: "au_tfn", value: match[0] });
    }
  }
}

const VERHOEFF_D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
] as const;
const VERHOEFF_P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
] as const;

function verhoeffValid(digits: string): boolean {
  let check = 0;
  for (let index = 0; index < digits.length; index += 1) {
    check = VERHOEFF_D[check]![Number(digits[digits.length - 1 - index])]!;
    if (index < digits.length - 1) check = VERHOEFF_P[index % 8]![check]!;
  }
  return check === 0;
}

const IN_AADHAAR = /(?<![\w.-])([2-9]\d{3})[ -](\d{4})[ -](\d{4})(?![\w-]|\.\d)/gu;
const IN_AADHAAR_BARE = /(?<![\w.-])([2-9]\d{11})(?![\w-]|\.\d)/gu;

function findInAadhaars(text: string, out: RegionalDetection[]): void {
  const candidates: { index: number; value: string }[] = [];
  for (const match of text.matchAll(IN_AADHAAR)) candidates.push({ index: match.index!, value: match[0] });
  for (const match of text.matchAll(IN_AADHAAR_BARE)) {
    if (labelledNear(text, match.index!, /aadhaar|aadhar|uidai/iu)) candidates.push({ index: match.index!, value: match[0] });
  }
  for (const candidate of candidates) {
    if (verhoeffValid(candidate.value.replace(/\D/g, ""))) {
      out.push({ start: candidate.index, end: candidate.index + candidate.value.length, category: "in_aadhaar", value: candidate.value });
    }
  }
}

const IN_PAN = /(?<![A-Za-z0-9])[A-Z]{3}[ABCFGHJLPT][A-Z]\d{4}[A-Z](?![A-Za-z0-9])/gu;

function findInPans(text: string, out: RegionalDetection[]): void {
  for (const match of text.matchAll(IN_PAN)) {
    out.push({ start: match.index!, end: match.index! + match[0].length, category: "in_pan", value: match[0] });
  }
}

/** Brazilian CPF: 11 digits with two modulus-11 check digits. */
function cpfValid(digits: string): boolean {
  if (/^(\d)\1{10}$/.test(digits)) return false;
  for (let round = 9; round <= 10; round += 1) {
    let sum = 0;
    for (let index = 0; index < round; index += 1) sum += Number(digits[index]) * (round + 1 - index);
    let check = (sum * 10) % 11;
    if (check === 10) check = 0;
    if (check !== Number(digits[round])) return false;
  }
  return true;
}

const BR_CPF_FORMATTED = /(?<![\w.-])\d{3}\.\d{3}\.\d{3}-\d{2}(?![\w-]|\.\d)/gu;
const BR_CPF_BARE = /(?<![\w.-])\d{11}(?![\w-]|\.\d)/gu;

function findBrCpfs(text: string, out: RegionalDetection[]): void {
  for (const match of text.matchAll(BR_CPF_FORMATTED)) {
    if (cpfValid(match[0].replace(/\D/g, ""))) {
      out.push({ start: match.index!, end: match.index! + match[0].length, category: "br_cpf", value: match[0] });
    }
  }
  for (const match of text.matchAll(BR_CPF_BARE)) {
    if (labelledNear(text, match.index!, /\bcpf\b/iu) && cpfValid(match[0])) {
      out.push({ start: match.index!, end: match.index! + match[0].length, category: "br_cpf", value: match[0] });
    }
  }
}

/** Japanese My Number: 12 digits whose last digit is a weighted modulus-11 check digit. */
function myNumberValid(digits: string): boolean {
  let sum = 0;
  for (let index = 0; index < 11; index += 1) {
    const position = index + 1;
    const weight = position <= 6 ? position + 1 : position - 5;
    sum += Number(digits[10 - index]) * weight;
  }
  let check = 11 - (sum % 11);
  if (check >= 10) check = 0;
  return check === Number(digits[11]);
}

const JP_MYNUMBER_FORMATTED = /(?<![\w.-])\d{4}[ -]\d{4}[ -]\d{4}(?![\w-]|\.\d)/gu;
const JP_MYNUMBER_BARE = /(?<![\w.-])\d{12}(?![\w-]|\.\d)/gu;

function findJpMyNumbers(text: string, out: RegionalDetection[]): void {
  for (const match of text.matchAll(JP_MYNUMBER_FORMATTED)) {
    const digits = match[0].replace(/\D/g, "");
    if (digits[0] !== "0" && myNumberValid(digits)) {
      out.push({ start: match.index!, end: match.index! + match[0].length, category: "jp_mynumber", value: match[0] });
    }
  }
  for (const match of text.matchAll(JP_MYNUMBER_BARE)) {
    if (labelledNear(text, match.index!, /my number/iu) && match[0][0] !== "0" && myNumberValid(match[0])) {
      out.push({ start: match.index!, end: match.index! + match[0].length, category: "jp_mynumber", value: match[0] });
    }
  }
}


/** Runs the detector for one regional category; the caller owns the category guard. */
export function findRegionalIdentifiers(
  category: PrivacyFilterBuiltinCategory,
  text: string,
  out: RegionalDetection[],
): void {
  switch (category) {
    case "uk_nino":
      findUkNinos(text, out);
      return;
    case "uk_nhs":
      findUkNhs(text, out);
      return;
    case "ca_sin":
      findCaSins(text, out);
      return;
    case "au_tfn":
      findAuTfns(text, out);
      return;
    case "in_aadhaar":
      findInAadhaars(text, out);
      return;
    case "in_pan":
      findInPans(text, out);
      return;
    case "br_cpf":
      findBrCpfs(text, out);
      return;
    case "jp_mynumber":
      findJpMyNumbers(text, out);
      return;
    default:
      return;
  }
}
