/** CRC-16-CCITT, Hamming(7,4) and the bit interleaver. Pure functions, no audio. */

/** CRC-16-CCITT-FALSE: polynomial 0x1021, initial value 0xFFFF. */
export function crc16(bytes: Uint8Array): number {
  let crc = 0xffff;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

/** Codeword layout, most significant bit first: p1 p2 d1 p3 d2 d3 d4 (positions 1..7). */
export function hammingEncode(nibble: number): number {
  const d1 = (nibble >> 3) & 1;
  const d2 = (nibble >> 2) & 1;
  const d3 = (nibble >> 1) & 1;
  const d4 = nibble & 1;
  const p1 = d1 ^ d2 ^ d4;
  const p2 = d1 ^ d3 ^ d4;
  const p3 = d2 ^ d3 ^ d4;
  return (p1 << 6) | (p2 << 5) | (d1 << 4) | (p3 << 3) | (d2 << 2) | (d3 << 1) | d4;
}

const CODEWORDS = Uint8Array.from({ length: 16 }, (_, n) => hammingEncode(n));

/** Hard-decision decode. Fixes any single flipped bit. */
export function hammingDecode(codeword: number): { nibble: number; corrected: boolean } {
  let syndrome = 0;
  for (let position = 1; position <= 7; position++) {
    if ((codeword >> (7 - position)) & 1) syndrome ^= position;
  }
  const fixed = syndrome === 0 ? codeword : codeword ^ (1 << (7 - syndrome));
  return {
    nibble: (((fixed >> 4) & 1) << 3) | (((fixed >> 2) & 1) << 2) | (((fixed >> 1) & 1) << 1) | (fixed & 1),
    corrected: syndrome !== 0,
  };
}

/**
 * Maximum-likelihood decode of seven soft bits (positive means 1, size is the confidence).
 * It uses how sure the detector was, so it also recovers many two-bit errors that the hard decoder cannot.
 */
export function hammingDecodeSoft(soft: ArrayLike<number>, offset = 0): { nibble: number; flipped: number; score: number } {
  let best = 0;
  let bestScore = -Infinity;
  for (let nibble = 0; nibble < 16; nibble++) {
    const codeword = CODEWORDS[nibble]!;
    let score = 0;
    for (let i = 0; i < 7; i++) score += (codeword >> (6 - i)) & 1 ? soft[offset + i]! : -soft[offset + i]!;
    if (score > bestScore) {
      bestScore = score;
      best = nibble;
    }
  }
  let flipped = 0;
  for (let i = 0; i < 7; i++) {
    const hard = soft[offset + i]! > 0 ? 1 : 0;
    if (hard !== ((CODEWORDS[best]! >> (6 - i)) & 1)) flipped++;
  }
  return { nibble: best, flipped, score: bestScore };
}

/** Bytes to Hamming-coded bits, high nibble first: 14 bits per byte. */
export function encodeBits(bytes: Uint8Array): Uint8Array {
  const bits = new Uint8Array(bytes.length * 14);
  let at = 0;
  for (const byte of bytes) {
    for (const nibble of [byte >> 4, byte & 15]) {
      const codeword = CODEWORDS[nibble]!;
      for (let i = 6; i >= 0; i--) bits[at++] = (codeword >> i) & 1;
    }
  }
  return bits;
}

/** Inverse of encodeBits, from soft bits. The score says how well the bits fit valid codewords. */
export function decodeSoftBits(soft: ArrayLike<number>): { bytes: Uint8Array; flipped: number; score: number } {
  let score = 0;
  const bytes = new Uint8Array(Math.floor(soft.length / 14));
  let flipped = 0;
  for (let i = 0; i < bytes.length; i++) {
    const high = hammingDecodeSoft(soft, i * 14);
    const low = hammingDecodeSoft(soft, i * 14 + 7);
    bytes[i] = (high.nibble << 4) | low.nibble;
    flipped += high.flipped + low.flipped;
    score += high.score + low.score;
  }
  return { bytes, flipped, score };
}

/**
 * Block interleaver: codewords are rows of 7, and the bits go out column by column.
 * One 4-FSK symbol carries two bits, so without this a single bad symbol would put two errors in one
 * codeword, which is more than Hamming(7,4) can fix.
 */
export function interleave(bits: Uint8Array): Uint8Array {
  const rows = bits.length / 7;
  const out = new Uint8Array(bits.length);
  let at = 0;
  for (let col = 0; col < 7; col++) for (let row = 0; row < rows; row++) out[at++] = bits[row * 7 + col]!;
  return out;
}

export function deinterleave(soft: ArrayLike<number>): Float32Array {
  const rows = soft.length / 7;
  const out = new Float32Array(soft.length);
  let at = 0;
  for (let col = 0; col < 7; col++) for (let row = 0; row < rows; row++) out[row * 7 + col] = soft[at++]!;
  return out;
}
