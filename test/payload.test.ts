import { describe, expect, it } from 'vitest';
import { byteLength, formatWifi, modeOf, parseWifi, safeUrl } from '../src/lib/payload.ts';

describe('wifi', () => {
  it('round-trips names and passwords with special characters', () => {
    for (const value of ['plain', 'semi;colon', 'back\\slash', 'a:b,c"d', ';;P:x;', 'emoji 👋', '\\;']) {
      const wifi = { ssid: value, password: value, encryption: 'WPA' as const };
      expect(parseWifi(formatWifi(wifi))).toEqual(wifi);
    }
  });
  it('writes the standard form', () => {
    expect(formatWifi({ ssid: 'Cafe', password: 'pw', encryption: 'WPA' })).toBe('WIFI:S:Cafe;T:WPA;P:pw;;');
    expect(formatWifi({ ssid: 'Cafe', password: 'ignored', encryption: 'nopass' })).toBe('WIFI:S:Cafe;T:nopass;;');
  });
  it('rejects text without a network name', () => {
    expect(parseWifi('WIFI:T:WPA;P:pw;;')).toBeNull();
    expect(parseWifi('hello')).toBeNull();
  });
});

describe('links', () => {
  it('only accepts http and https', () => {
    expect(safeUrl('https://ug.edu.gh/a?b=c')).toBe('https://ug.edu.gh/a?b=c');
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'see https://a.com', 'https://', 'intent://x']) {
      expect(safeUrl(bad)).toBeNull();
    }
  });
  it('flags a link only when the whole message is one', () => {
    expect(modeOf(' https://a.com ')).toBe('url');
    expect(modeOf('read https://a.com')).toBe('text');
  });
  it('counts bytes, not characters', () => expect(byteLength('👋')).toBe(4));
});
