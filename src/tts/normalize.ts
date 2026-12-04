/**
 * Case normalization for the eSpeak-lineage engines.
 *
 * Every string in this app is all caps by design (the amber CRT look), but
 * eSpeak reads some all-caps tokens as initialisms rather than words. Measured
 * against the real synths:
 *
 *   meSpeak (eSpeak):        "IT" 1383ms vs "it" 1023ms; the extra third of a
 *                            second is the letters being spelled out.
 *   phonemizer (eSpeak NG,   "IT" -> /ˌaɪtˈiː/ ("eye-tee")  vs "it" -> /ˈɪt/
 *   the tokenizer kokoro-js  "US" -> /jˌuːˈɛs/ ("you-ess") vs "us" -> /ˈʌs/
 *   runs input through)
 *
 * Lowercasing costs nothing and fixes both. The rule that spells initialisms out
 * is not case-driven: "fbi", "cpu", "dna", "usb", "http" and "cia" all still
 * spell out correctly in lowercase, with byte-identical phonemes. Only tokens
 * that are both a real lowercase word and a common initialism differ, and there
 * the lowercase reading is the one we want. Across all 1089 distinct words of
 * the shipped corpora, exactly two change segmentally: IT and US.
 *
 * Deliberate letter-by-letter spelling still works by spacing the letters —
 * "N A S A" phonemizes to /ˈɛn ɐ ˈɛs ˈeɪ/ in either case.
 *
 * SAM is deliberately not normalized: its reciter uppercases internally, so
 * "IT", "it" and "It" already converge on the same " IHT", and leaving its input
 * untouched keeps the phoneme round-trip (convert, tokenize, corrupt, serialize)
 * unaffected by this module.
 *
 * This applies only to the text-only engines (`caps.phonemes === false`), so
 * there is never a phoneme string here to protect from case folding.
 */
export function normalizeForEspeak(text: string): string {
  return text.toLowerCase();
}
