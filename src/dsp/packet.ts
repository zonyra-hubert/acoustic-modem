/** Packet framing: header, payload and checksum, and their mapping to 4-FSK symbols. */
import { BITS_PER_SYMBOL, CRC_BYTES, HEADER_BYTES, MAX_PAYLOAD_BYTES } from './constants.ts';
import { crc16, decodeSoftBits, deinterleave, encodeBits, interleave } from './fec.ts';

export const PROTOCOL_VERSION = 1;

/** Low nibble of header byte 0. */
export const MODES = ['text', 'url', 'wifi', 'offer', 'answer'] as const;
export type Mode = (typeof MODES)[number];

const CODED_BITS_PER_BYTE = 14;
export const HEADER_SYMBOLS = (HEADER_BYTES * CODED_BITS_PER_BYTE) / BITS_PER_SYMBOL;

/** Symbols in the whole frame, header included. */
export function frameSymbols(payloadBytes: number): number {
  return HEADER_SYMBOLS + ((payloadBytes + CRC_BYTES) * CODED_BITS_PER_BYTE) / BITS_PER_SYMBOL;
}

function toSymbols(bytes: Uint8Array): number[] {
  const bits = interleave(encodeBits(bytes));
  const symbols: number[] = [];
  for (let i = 0; i < bits.length; i += 2) symbols.push((bits[i]! << 1) | bits[i + 1]!);
  return symbols;
}

/** The header is its own block, so the receiver can read the length before the rest arrives. */
export function encodePacket(payload: Uint8Array, mode: Mode): number[] {
  if (payload.length < 1 || payload.length > MAX_PAYLOAD_BYTES) {
    throw new RangeError(`Payload must be 1 to ${MAX_PAYLOAD_BYTES} bytes, got ${payload.length}`);
  }
  const header = Uint8Array.of((PROTOCOL_VERSION << 4) | MODES.indexOf(mode), payload.length);
  const crc = crc16(Uint8Array.of(...header, ...payload));
  return [...toSymbols(header), ...toSymbols(Uint8Array.of(...payload, crc >> 8, crc & 0xff))];
}

export interface Header {
  bytes: Uint8Array;
  mode: Mode;
  length: number;
  flipped: number;
}

/** Null when the bits cannot be a header this version understands. */
export function decodeHeader(soft: ArrayLike<number>): Header | null {
  const { bytes, flipped } = decodeSoftBits(deinterleave(soft));
  const mode = MODES[bytes[0]! & 15];
  if (bytes[0]! >> 4 !== PROTOCOL_VERSION || !mode || bytes[1] === 0) return null;
  return { bytes, mode, length: bytes[1]!, flipped };
}

export interface Body {
  ok: boolean;
  payload: Uint8Array;
  flipped: number;
  score: number;
}

export function decodeBody(soft: ArrayLike<number>, header: Header): Body {
  const { bytes, flipped, score } = decodeSoftBits(deinterleave(soft));
  const payload = bytes.slice(0, header.length);
  const received = (bytes[header.length]! << 8) | bytes[header.length + 1]!;
  return { ok: crc16(Uint8Array.of(...header.bytes, ...payload)) === received, payload, flipped, score };
}

const SEARCH_STEP = 8;
/** Places tried together, each as lost, repeated or fine: 3^5 combinations. */
export const MAX_SUSPECTS = 5;
/** How far, in symbols, a slip may be from the dip that gave it away. */
const NUDGE = 6;
/** Few candidates meet the CRC, so it is very unlikely to be passed by luck: 4 in 65,536. */
const SEARCH_TESTS = 2;

/**
 * Second chance for a body that failed its checksum. A dropped or repeated stretch of audio shifts every
 * later symbol by one, which no error correction can fix. First it tries one shift at every place; then
 * combinations of shifts at the `suspects`, the symbols that were unclear. Candidates are ranked by how well
 * they fit valid codewords, and the checksum decides among the best.
 * `soft` carries a few symbols more than the body, for shifts that push its end back.
 */
export function recoverSlip(soft: readonly number[], header: Header, suspects: readonly number[]): Body | null {
  const symbols = frameSymbols(header.length) - HEADER_SYMBOLS;
  type Slip = { at: number; kind: 'lost' | 'repeated' };
  const attempt = (slips: readonly Slip[]): Body => {
    const stream: number[] = [];
    let from = 0;
    for (const { at, kind } of slips) {
      stream.push(...soft.slice(from * BITS_PER_SYMBOL, at * BITS_PER_SYMBOL));
      if (kind === 'lost') stream.push(0, 0);
      from = kind === 'lost' ? at : at + 1;
    }
    stream.push(...soft.slice(from * BITS_PER_SYMBOL));
    const bits = symbols * BITS_PER_SYMBOL;
    while (stream.length < bits) stream.push(0);
    return decodeBody(stream.slice(0, bits), header);
  };
  const accept = (candidates: Body[]) =>
    candidates.sort((a, b) => b.score - a.score).slice(0, SEARCH_TESTS).find((body) => body.ok) ?? null;

  const kinds = ['lost', 'repeated'] as const;
  let peak: Slip = { at: 0, kind: 'lost' };
  let peakScore = -Infinity;
  for (let at = 0; at < symbols; at += SEARCH_STEP) {
    for (const kind of kinds) {
      const { score } = attempt([{ at, kind }]);
      if (score > peakScore) [peak, peakScore] = [{ at, kind }, score];
    }
  }
  const around: Body[] = [];
  for (let at = Math.max(0, peak.at - SEARCH_STEP + 1); at < Math.min(symbols, peak.at + SEARCH_STEP); at++) {
    around.push(attempt([{ ...peak, at }]));
  }
  const single = accept(around);
  if (single) return single;

  const places = suspects.slice(0, MAX_SUSPECTS).sort((a, b) => a - b);
  const combined: { slips: Slip[]; body: Body }[] = [];
  for (let code = 1; code < 3 ** places.length; code++) {
    const slips: Slip[] = [];
    places.forEach((at, i) => {
      const choice = Math.floor(code / 3 ** i) % 3;
      if (choice > 0) slips.push({ at, kind: kinds[choice - 1]! });
    });
    combined.push({ slips, body: attempt(slips) });
  }
  if (combined.length === 0) return null;
  // A dip is only near its slip, so move each slip of the best combinations to where the codewords fit best.
  combined.sort((a, b) => b.body.score - a.body.score);
  const refined = combined.slice(0, SEARCH_TESTS).map(({ slips, body }) => {
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < slips.length; i++) {
        const { at: home, kind } = slips[i]!;
        for (let at = home - NUDGE; at <= home + NUDGE; at++) {
          if (at < 0 || at >= symbols) continue;
          const moved = slips.map((s, k) => (k === i ? { at, kind } : s)).sort((a, b) => a.at - b.at);
          const candidate = attempt(moved);
          if (candidate.score > body.score) [slips, body] = [moved, candidate];
        }
      }
    }
    return body;
  });
  return accept(refined);
}

/** Soft value of both bits of a symbol from its four tone powers: positive means 1. */
export function softBits(powers: ArrayLike<number>): [number, number] {
  const a = [0, 1, 2, 3].map((i) => Math.sqrt(powers[i]!)) as [number, number, number, number];
  const sum = a[0] + a[1] + a[2] + a[3] || 1;
  return [
    (Math.max(a[2], a[3]) - Math.max(a[0], a[1])) / sum,
    (Math.max(a[1], a[3]) - Math.max(a[0], a[2])) / sum,
  ];
}
