import { describe, expect, it } from 'vitest';
import { airtime } from '../src/dsp/modulator.ts';
import { buildSdp, codeTag, decodeCode, encodeCode, type Endpoint, parseSdp } from '../src/lib/pairing.ts';

const FINGERPRINT = Array.from({ length: 32 }, (_, i) => (i * 37 + 5) & 255);
const HEX = FINGERPRINT.map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join(':');
const sdp = (ufrag: string, pwd: string, candidates: string[]) =>
  ['v=0', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', ...candidates, `a=ice-ufrag:${ufrag}`, `a=ice-pwd:${pwd}`, `a=fingerprint:sha-256 ${HEX}`, 'a=setup:actpass', ''].join('\r\n');
const CHROME = sdp('aB+/', 'abcdefghijklmnopQRST+/09', [
  'a=candidate:1 1 udp 2122260223 127.0.0.1 1000 typ host generation 0',
  'a=candidate:2 1 udp 2122260223 169.254.3.4 1000 typ host generation 0',
  'a=candidate:3 1 udp 2122260223 2001:db8::1 1000 typ host generation 0',
  'a=candidate:4 1 udp 2122260223 8f3c1d2e-0a1b-4c3d-9e8f-001122334455.local 50001 typ host generation 0',
  'a=candidate:5 1 tcp 1518280447 192.168.1.20 9 typ host tcptype active',
  'a=candidate:6 1 udp 2122260223 192.168.1.20 54321 typ host generation 0',
]);
const FIREFOX = sdp('0a1b2c3d', '00112233445566778899aabbccddeeff', ['a=candidate:0 1 UDP 2122252543 10.0.0.7 65535 typ host']);
const endpoint: Endpoint = parseSdp(CHROME);

describe('connection code', () => {
  it('keeps only addresses another device could reach, real ones first', () => {
    expect(endpoint.candidates).toEqual([
      { address: '192.168.1.20', port: 54321 },
      { address: '8f3c1d2e-0a1b-4c3d-9e8f-001122334455.local', port: 50001 },
    ]);
  });
  it('round-trips Chrome and Firefox descriptions', async () => {
    for (const text of [CHROME, FIREFOX]) {
      const parsed = parseSdp(text);
      const offer = encodeCode(parsed);
      expect(decodeCode(offer, 'offer')!.endpoint).toEqual(parsed);
      const tag = await codeTag(offer);
      expect(decodeCode(encodeCode(parsed, tag), 'answer')).toEqual({ endpoint: parsed, tag });
      expect(parseSdp(buildSdp(parsed, 'active'))).toEqual(parsed);
    }
  });
  it('plays in about 20 seconds with one address', () => {
    const one = { ...endpoint, candidates: endpoint.candidates.slice(0, 1) };
    expect(airtime(encodeCode(one, Uint8Array.of(1, 2)).length)).toBeLessThan(21);
  });
  it('rejects every truncation', () => {
    const code = encodeCode({ ...endpoint, candidates: endpoint.candidates.slice(0, 1) });
    for (let n = 0; n < code.length; n++) {
      const decoded = decodeCode(code.slice(0, n), 'offer');
      // Cut exactly between the fixed part and the address, it is a valid code without addresses.
      expect(decoded === null || decoded.endpoint.candidates.length === 0).toBe(true);
    }
  });
  it('never throws on noise, and never lets noise inject lines into the description', () => {
    let seed = 1;
    const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 16;
    for (let i = 0; i < 3000; i++) {
      const bytes = Uint8Array.from({ length: random() % 256 }, () => random() & 255);
      bytes[0] = 1;
      const decoded = decodeCode(bytes, 'offer');
      if (decoded) expect(buildSdp(decoded.endpoint, 'active').split('\r\n').length).toBe(15 + decoded.endpoint.candidates.length);
    }
  });
  it('rejects loopback and multicast addresses from the air', () => {
    for (const address of ['127.0.0.1', '0.0.0.0', '224.0.0.251', '255.255.255.255', '169.254.1.1']) {
      const code = encodeCode({ ...endpoint, candidates: [{ address, port: 80 }] });
      expect(decodeCode(code, 'offer')).toBeNull();
    }
  });
});
