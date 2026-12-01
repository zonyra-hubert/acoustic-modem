/**
 * The connection code that is played as sound: just enough of a WebRTC description to rebuild the rest.
 * Codes are heard from the air, so decoding treats every byte as untrusted.
 */

const FORMAT = 1;
const FINGERPRINT_BYTES = 32;
const TAG_BYTES = 2;
/** Each address costs about two seconds of sound. One side's working address is enough for both. */
const MAX_CANDIDATES = 3;
const ICE_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

type Bytes = Uint8Array<ArrayBuffer>;

export interface Candidate {
  /** An IPv4 address, or the <uuid>.local name browsers use when they hide it. */
  address: string;
  port: number;
}

export interface Endpoint {
  /** SHA-256 of the certificate this device will prove it owns. */
  fingerprint: Bytes;
  ufrag: string;
  pwd: string;
  candidates: Candidate[];
}

const MDNS = /^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})\.local$/i;

function addressBytes(address: string): number[] | null {
  const uuid = MDNS.exec(address);
  if (uuid) return uuid.slice(1).join('').match(/../g)!.map((h) => parseInt(h, 16));
  const parts = address.split('.');
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)) return null;
  return parts.map(Number);
}

function usable({ address, port }: Candidate): boolean {
  const bytes = addressBytes(address);
  if (!bytes || port < 1 || port > 65535) return false;
  // Loopback and link-local addresses never lead to another device.
  return bytes.length === 16 || !(bytes[0] === 0 || bytes[0] === 127 || (bytes[0] === 169 && bytes[1] === 254) || bytes[0]! >= 224);
}

/** Reads what the code needs out of a description this browser made. */
export function parseSdp(sdp: string): Endpoint {
  const field = (pattern: RegExp) => pattern.exec(sdp)?.[1]?.trim();
  const fingerprint = field(/^a=fingerprint:sha-256 ([0-9a-f:]+)/im);
  const ufrag = field(/^a=ice-ufrag:(.+)$/m);
  const pwd = field(/^a=ice-pwd:(.+)$/m);
  if (!fingerprint || !ufrag || !pwd) throw new Error('This browser made a connection description Earshot cannot read.');
  const candidates: Candidate[] = [];
  for (const [, address, port] of sdp.matchAll(/^a=candidate:\S+ 1 udp \d+ (\S+) (\d+) typ host/gim)) {
    const candidate = { address: address!, port: Number(port) };
    if (usable(candidate) && !candidates.some((c) => c.address === candidate.address)) candidates.push(candidate);
  }
  // Real addresses first: hidden ones only resolve on networks that carry multicast.
  candidates.sort((a, b) => Number(MDNS.test(a.address)) - Number(MDNS.test(b.address)));
  return {
    fingerprint: Uint8Array.from(fingerprint.split(':'), (h) => parseInt(h, 16)),
    ufrag, pwd, candidates: candidates.slice(0, MAX_CANDIDATES),
  };
}

/** Rebuilds a full data-channel description, as the answer to our own offer. */
export function buildSdp({ fingerprint, ufrag, pwd, candidates }: Endpoint, setup: 'active' | 'passive'): string {
  const hex = Array.from(fingerprint, (b) => b.toString(16).padStart(2, '0').toUpperCase()).join(':');
  return [
    'v=0', 'o=- 1 1 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0',
    `a=ice-ufrag:${ufrag}`, `a=ice-pwd:${pwd}`, `a=fingerprint:sha-256 ${hex}`, `a=setup:${setup}`,
    'a=mid:0', 'a=sctp-port:5000', 'a=max-message-size:262144',
    ...candidates.map((c, i) => `a=candidate:${i + 1} 1 udp ${2122260223 - i * 256} ${c.address} ${c.port} typ host`),
    '',
  ].join('\r\n');
}

/** `tag` ties an answer to the offer it answers. */
export function encodeCode({ fingerprint, ufrag, pwd, candidates }: Endpoint, tag?: Bytes): Bytes {
  if (fingerprint.length !== FINGERPRINT_BYTES) throw new Error('Unexpected certificate fingerprint.');
  const out = [FORMAT, ...(tag ?? []), ...fingerprint, ufrag.length, pwd.length];
  let held = 0;
  let bits = 0;
  for (const char of ufrag + pwd) {
    const value = ICE_CHARS.indexOf(char);
    if (value < 0) throw new Error('Unexpected character in the connection details.');
    held = (held << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((held >> bits) & 255);
      held &= (1 << bits) - 1;
    }
  }
  if (bits > 0) out.push((held << (8 - bits)) & 255);
  for (const { address, port } of candidates) {
    const bytes = addressBytes(address)!;
    out.push(bytes.length, ...bytes, port >> 8, port & 255);
  }
  return Uint8Array.from(out);
}

/** Null for anything that is not a well-formed code. */
export function decodeCode(code: Uint8Array, kind: 'offer' | 'answer'): { endpoint: Endpoint; tag: Bytes } | null {
  let at = 0;
  const take = (n: number): Bytes | null => {
    if (at + n > code.length) return null;
    at += n;
    return Uint8Array.from(code.subarray(at - n, at));
  };
  if (take(1)?.[0] !== FORMAT) return null;
  const tag = take(kind === 'answer' ? TAG_BYTES : 0);
  const fingerprint = take(FINGERPRINT_BYTES);
  const lengths = take(2);
  if (!tag || !fingerprint || !lengths) return null;
  const [ufragLength, pwdLength] = [lengths[0]!, lengths[1]!];
  // The limits RFC 8839 sets on both.
  if (ufragLength < 4 || pwdLength < 22) return null;
  const packed = take(Math.ceil(((ufragLength + pwdLength) * 6) / 8));
  if (!packed) return null;
  const chars = Array.from({ length: ufragLength + pwdLength }, (_, i) => {
    const bit = i * 6;
    const pair = (packed[bit >> 3]! << 8) | (packed[(bit >> 3) + 1] ?? 0);
    return ICE_CHARS[(pair >> (10 - (bit & 7))) & 63]!;
  }).join('');
  const candidates: Candidate[] = [];
  while (at < code.length) {
    const size = take(1)![0]!;
    const bytes = size === 4 || size === 16 ? take(size) : null;
    const port = take(2);
    if (!bytes || !port || candidates.length === MAX_CANDIDATES) return null;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    const address = size === 4 ? [...bytes].join('.') : `${hex.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-')}.local`;
    const candidate = { address, port: (port[0]! << 8) | port[1]! };
    if (!usable(candidate)) return null;
    candidates.push(candidate);
  }
  return { endpoint: { fingerprint, ufrag: chars.slice(0, ufragLength), pwd: chars.slice(ufragLength), candidates }, tag };
}

export async function sha256(...parts: Uint8Array[]): Promise<Bytes> {
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return new Uint8Array(await crypto.subtle.digest('SHA-256', all));
}

export const codeTag = async (offer: Uint8Array): Promise<Bytes> => (await sha256(offer)).slice(0, TAG_BYTES);

export const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
