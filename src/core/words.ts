/**
 * Compact case-insensitive FNV-1a 2-hash Bloom filter for fast cross-file
 * reference, rename, move, and call-hierarchy pre-screening.
 * Handles hyphenated cmdlets, dotted names (`My.Helpers`), and digit-prefixed stems (`01-Init`).
 */

export interface WordFilter {
  bits: Uint32Array;
  mask: number;
}

function isWordChar(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95;
}

function fnv1aSlice(text: string, start: number, end: number, seed: number): number {
  let h = seed >>> 0;
  for (let i = start; i < end; i++) {
    let c = text.charCodeAt(i);
    if (c >= 65 && c <= 90) c += 32;
    h ^= c;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/**
 * Zero-allocation single-pass char-code Bloom filter builder.
 * Inserts every full hyphenated token (`Get-ChildItem`) AND each segment (`Get`, `ChildItem`).
 */
export function wordFilter(text: string): WordFilter {
  let numBits = 256;
  const target = Math.max(256, text.length);
  while (numBits < target && numBits < 1 << 20) numBits <<= 1;
  const bits = new Uint32Array(numBits >>> 5);
  const mask = numBits - 1;

  const insertRange = (start: number, end: number) => {
    if (end <= start) return;
    const h1 = fnv1aSlice(text, start, end, 0x811c9dc5) & mask;
    const h2 = fnv1aSlice(text, start, end, 0x050c5d1f) & mask;
    bits[h1 >>> 5] |= 1 << (h1 & 31);
    bits[h2 >>> 5] |= 1 << (h2 & 31);
  };

  const len = text.length;
  let i = 0;
  while (i < len) {
    if (!isWordChar(text.charCodeAt(i))) {
      i++;
      continue;
    }
    const wordStart = i;
    let segStart = i;
    let hasDash = false;
    while (i < len) {
      const c = text.charCodeAt(i);
      if (isWordChar(c)) {
        i++;
        continue;
      }
      if (c === 45 && i + 1 < len && isWordChar(text.charCodeAt(i + 1))) {
        insertRange(segStart, i);
        hasDash = true;
        i++;
        segStart = i;
        continue;
      }
      break;
    }
    if (hasDash) insertRange(segStart, i);
    insertRange(wordStart, i);
  }
  return { bits, mask };
}

function hasWordRange(filter: WordFilter, text: string, start: number, end: number): boolean {
  const h1 = fnv1aSlice(text, start, end, 0x811c9dc5) & filter.mask;
  if ((filter.bits[h1 >>> 5] & (1 << (h1 & 31))) === 0) return false;
  const h2 = fnv1aSlice(text, start, end, 0x050c5d1f) & filter.mask;
  return (filter.bits[h2 >>> 5] & (1 << (h2 & 31))) !== 0;
}

/**
 * Checks every alphanumeric/hyphenated segment of `word` so dotted names
 * (`My.Helpers`, `Get-Foo.Bar`) and digit-leading filenames (`01-Init`) never false-negative.
 */
export function mayMention(filter: WordFilter, word: string): boolean {
  let i = 0;
  const len = word.length;
  while (i < len && (word.charCodeAt(i) === 36 || word.charCodeAt(i) === 64)) i++;
  if (i >= len) return true;
  let checkedAny = false;
  while (i < len) {
    if (!isWordChar(word.charCodeAt(i))) {
      i++;
      continue;
    }
    const start = i;
    while (i < len) {
      const c = word.charCodeAt(i);
      if (isWordChar(c)) {
        i++;
        continue;
      }
      if (c === 45 && i + 1 < len && isWordChar(word.charCodeAt(i + 1))) {
        i++;
        continue;
      }
      break;
    }
    checkedAny = true;
    if (!hasWordRange(filter, word, start, i)) return false;
  }
  return checkedAny || true;
}
