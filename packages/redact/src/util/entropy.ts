/** Shannon entropy in bits per character. */
export function entropy(s: string): number {
  if (s.length === 0) return 0;
  const counts = new Map<number, number>();
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

const VOWELS = new Set([..."aeiouy"]);

/** Rough "is this run of lowercase letters pronounceable" check. */
function wordish(run: string): boolean {
  if (run.length < 2) return false;
  let vowels = 0;
  let maxConsonants = 0;
  let consonants = 0;
  for (const ch of run) {
    if (VOWELS.has(ch)) {
      vowels++;
      consonants = 0;
    } else {
      consonants++;
      if (consonants > maxConsonants) maxConsonants = consonants;
    }
  }
  const ratio = vowels / run.length;
  return ratio >= 0.2 && ratio <= 0.7 && maxConsonants <= 4;
}

/**
 * Approximates betterleaks' tokenRatio (characters per BPE token, o200k) without a
 * tokenizer: pronounceable letter runs cost ~1 token per 4 chars, other letter runs
 * ~1 per 1.5 chars, digit runs 1 per 3, punctuation 1 each. Random secrets land well
 * below 2.5; word-like identifiers and placeholders land above it.
 */
export function tokenRatio(s: string): number {
  if (!s) return 0;
  let tokens = 0;
  const re = /([A-Z]?[a-z]+)|([A-Z]+(?![a-z]))|(\d+)|([^A-Za-z\d])/g;
  for (const m of s.matchAll(re)) {
    if (m[1]) {
      const lower = m[1].toLowerCase();
      tokens += wordish(lower) ? Math.ceil(lower.length / 4) : Math.ceil(lower.length / 1.5);
    } else if (m[2]) {
      tokens += wordish(m[2].toLowerCase()) && m[2].length <= 6 ? 1 : Math.ceil(m[2].length / 1.5);
    } else if (m[3]) {
      tokens += Math.ceil(m[3].length / 3);
    } else {
      tokens += 1;
    }
  }
  return tokens === 0 ? 0 : s.length / tokens;
}

/** True when a token is mostly made of word-like segments (identifiers, prose). */
export function looksLikeWords(s: string): boolean {
  return tokenRatio(s) >= 2.5;
}
