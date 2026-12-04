/**
 * SAM phoneme alphabet, classification, tokenization and serialization.
 *
 * SAM phonetic input uses 1-2 char codes (see the sam-js parser tables).
 * Vowels may carry a stress digit 1-8. A SAM phoneme string is tokenized by
 * greedy longest-match against the known inventory so the glitch engine can
 * manipulate discrete phonemes, then re-serialized for re-synthesis.
 */

import type { PhonemeToken } from '../tts/types';

// Vowels and diphthongs (these can take stress), from SAM's PhonemeNameTable.
const VOWELS = [
  'IY',
  'IH',
  'EH',
  'AE',
  'AA',
  'AH',
  'AO',
  'UH',
  'AX',
  'IX',
  'ER',
  'UX',
  'OH',
  'EY',
  'AY',
  'OY',
  'AW',
  'OW',
  'UW',
  'UL',
  'UM',
  'UN',
] as const;

// Consonants and semivowels (SAM uses single letters or letter+symbol).
const CONSONANTS = [
  'R',
  'L',
  'W',
  'Y',
  'WH',
  'M',
  'N',
  'NX',
  'DX',
  'Q',
  'S',
  'SH',
  'F',
  'TH',
  '/H',
  'Z',
  'ZH',
  'V',
  'DH',
  'CH',
  'J',
  'B',
  'D',
  'G',
  'GX',
  'P',
  'T',
  'K',
  'KX',
  'RX',
  'LX',
] as const;

const PUNCT = [' ', '.', '?', ',', '-'] as const;

// Longest-match ordering: 2-char codes before 1-char.
const ALL_CODES = [...VOWELS, ...CONSONANTS].slice().sort((a, b) => b.length - a.length);

const VOWEL_SET = new Set<string>(VOWELS);
const PUNCT_SET = new Set<string>(PUNCT);

export function classOf(code: string): PhonemeToken['cls'] {
  if (PUNCT_SET.has(code)) return 'punct';
  return VOWEL_SET.has(code) ? 'vowel' : 'consonant';
}

/**
 * Tokenize a raw SAM phoneme string (e.g. "/HEH3LOW") into tokens.
 * Greedy: match the longest known code at each position, capturing a trailing
 * stress digit for vowels. Unknown characters become single-character tokens.
 */
export function tokenizeSam(phonemeStr: string): PhonemeToken[] {
  const tokens: PhonemeToken[] = [];
  let i = 0;
  const s = phonemeStr;
  while (i < s.length) {
    const ch = s[i];
    if (PUNCT_SET.has(ch)) {
      tokens.push({ p: ch, cls: 'punct' });
      i++;
      continue;
    }
    let matched: string | null = null;
    for (const code of ALL_CODES) {
      if (s.startsWith(code, i)) {
        matched = code;
        break;
      }
    }
    if (!matched) {
      // Consume one character so the loop always advances.
      matched = ch;
      i++;
    } else {
      i += matched.length;
    }
    let stress = '';
    if (i < s.length && /[1-8]/.test(s[i])) {
      stress = s[i];
      i++;
    }
    tokens.push({ p: matched, stress: stress || undefined, cls: classOf(matched) });
  }
  return tokens;
}

/** Re-serialize tokens back into a SAM phonetic input string. */
export function serializeSam(tokens: PhonemeToken[]): string {
  return tokens.map((t) => t.p + (t.stress ?? '')).join('');
}

export const VOWEL_TOKENS = VOWELS;
export const CONSONANT_TOKENS = CONSONANTS;

// Continuants can be sustained ("mmmmm", "ahhhh", "shshsh"); stops and
// affricates (B D G P T K, CH, J, flaps) are transient and only re-articulate.
// Used by the `elongate` glitch op.
const CONTINUANT_CONSONANTS = new Set<string>([
  'R',
  'L',
  'W',
  'Y',
  'WH',
  'M',
  'N',
  'NX',
  'S',
  'SH',
  'F',
  'TH',
  '/H',
  'Z',
  'ZH',
  'V',
  'DH',
  'RX',
  'LX',
]);

export function isContinuant(code: string): boolean {
  return VOWEL_SET.has(code) || CONTINUANT_CONSONANTS.has(code);
}
