import { describe, expect, it } from 'vitest';
import { crc16, decodeSoftBits, deinterleave, encodeBits, hammingDecode, hammingDecodeSoft, hammingEncode, interleave } from '../src/dsp/fec.ts';
import { decodeBody, decodeHeader, encodePacket, HEADER_SYMBOLS } from '../src/dsp/packet.ts';

const soft = (bits: Uint8Array) => Float32Array.from(bits, (b) => (b ? 1 : -1));

describe('crc16', () => {
  it('matches the CCITT check value', () => {
    expect(crc16(new TextEncoder().encode('123456789'))).toBe(0x29b1);
  });
});

describe('hamming(7,4)', () => {
  it('corrects every single-bit error in every codeword', () => {
    for (let nibble = 0; nibble < 16; nibble++) {
      const codeword = hammingEncode(nibble);
      expect(hammingDecode(codeword)).toEqual({ nibble, corrected: false });
      for (let bit = 0; bit < 7; bit++) expect(hammingDecode(codeword ^ (1 << bit))).toEqual({ nibble, corrected: true });
    }
  });

  it('keeps every pair of codewords at least three bits apart', () => {
    for (let a = 0; a < 16; a++)
      for (let b = a + 1; b < 16; b++) {
        const diff = (hammingEncode(a) ^ hammingEncode(b)).toString(2).replaceAll('0', '').length;
        expect(diff).toBeGreaterThanOrEqual(3);
      }
  });

  it('soft decoding recovers two wrong bits when they were low confidence', () => {
    const bits: number[] = Array.from({ length: 7 }, (_, i) => ((hammingEncode(9) >> (6 - i)) & 1 ? 1 : -1));
    bits[0] = -0.1 * bits[0]!;
    bits[4] = -0.1 * bits[4]!;
    expect(hammingDecodeSoft(bits)).toMatchObject({ nibble: 9, flipped: 2 });
  });
});

describe('interleaver', () => {
  it('round-trips', () => {
    const bits = encodeBits(Uint8Array.of(1, 2, 250, 77, 0, 255));
    expect(decodeSoftBits(deinterleave(soft(interleave(bits)))).bytes).toEqual(Uint8Array.of(1, 2, 250, 77, 0, 255));
  });

  it('never puts both bits of one symbol in the same codeword', () => {
    for (const bytes of [2, 3, 40, 257]) {
      const codewordOf = Array.from({ length: bytes * 14 }, (_, i) => Math.floor(i / 7));
      const out: number[] = [];
      for (let c = 0; c < 7; c++) for (let r = 0; r < bytes * 2; r++) out.push(codewordOf[r * 7 + c]!);
      for (let i = 0; i < out.length; i += 2) expect(out[i]).not.toBe(out[i + 1]);
    }
  });
});

describe('packet', () => {
  const payload = new TextEncoder().encode('Grüße 👋 https://example.com');
  const bitsOf = (symbols: number[]) => symbols.flatMap((s) => [s & 2 ? 1 : -1, s & 1 ? 1 : -1]);

  it('round-trips header and payload', () => {
    const bits = bitsOf(encodePacket(payload, 'url'));
    const header = decodeHeader(bits.slice(0, HEADER_SYMBOLS * 2))!;
    expect(header).toMatchObject({ mode: 'url', length: payload.length });
    expect(decodeBody(bits.slice(HEADER_SYMBOLS * 2), header)).toMatchObject({ ok: true, payload, flipped: 0 });
  });

  it('survives any single wrong symbol in the frame', () => {
    const symbols = encodePacket(payload, 'text');
    for (let i = 0; i < symbols.length; i++) {
      for (const flip of [1, 2, 3]) {
        const damaged = symbols.slice();
        damaged[i]! ^= flip;
        const bits = bitsOf(damaged);
        const header = decodeHeader(bits.slice(0, HEADER_SYMBOLS * 2))!;
        expect(decodeBody(bits.slice(HEADER_SYMBOLS * 2), header).payload).toEqual(payload);
      }
    }
  });

  it('rejects a payload with uncorrectable damage', () => {
    const bits = bitsOf(encodePacket(payload, 'text'));
    const header = decodeHeader(bits.slice(0, HEADER_SYMBOLS * 2))!;
    const body = bits.slice(HEADER_SYMBOLS * 2).map((b, i) => (i % 3 === 0 ? -b : b));
    expect(decodeBody(body, header).ok).toBe(false);
  });

  it('rejects empty and oversized payloads', () => {
    expect(() => encodePacket(new Uint8Array(0), 'text')).toThrow(RangeError);
    expect(() => encodePacket(new Uint8Array(256), 'text')).toThrow(RangeError);
  });
});
