/** What a payload means: plain text, a link, or Wi-Fi details in the WIFI: format that QR codes use. */
import { MAX_PAYLOAD_BYTES } from '../dsp/constants.ts';
import type { Mode } from '../dsp/packet.ts';

export type Encryption = 'WPA' | 'WEP' | 'nopass';

export interface Wifi {
  ssid: string;
  password: string;
  encryption: Encryption;
}

const escape = (value: string) => value.replace(/[\\;,:"]/g, '\\$&');

export function formatWifi({ ssid, password, encryption }: Wifi): string {
  const pass = encryption === 'nopass' ? '' : `P:${escape(password)};`;
  return `WIFI:S:${escape(ssid)};T:${encryption};${pass};`;
}

export function parseWifi(text: string): Wifi | null {
  if (!text.startsWith('WIFI:')) return null;
  const fields: Record<string, string> = {};
  for (const [, key, value] of text.slice(5).matchAll(/([A-Z]):((?:\\.|[^\\;])*);/gs)) {
    fields[key!] = value!.replace(/\\(.)/gs, '$1');
  }
  if (!fields.S) return null;
  const type = fields.T?.toUpperCase();
  return { ssid: fields.S, password: fields.P ?? '', encryption: type === 'WEP' ? 'WEP' : type === 'WPA' ? 'WPA' : 'nopass' };
}

/**
 * The link to open, or null. Anyone in earshot can send a payload, so only http and https are ever opened:
 * never javascript:, data: or an app scheme.
 */
export function safeUrl(text: string): string | null {
  const trimmed = text.trim();
  if (!/^https?:\/\/\S+$/i.test(trimmed)) return null;
  try {
    return new URL(trimmed).href;
  } catch {
    return null;
  }
}

export const modeOf = (text: string): Mode => (safeUrl(text) ? 'url' : 'text');

export const byteLength = (text: string) => new TextEncoder().encode(text).length;

export const fits = (bytes: number) => bytes >= 1 && bytes <= MAX_PAYLOAD_BYTES;
