/** Full modem over simulated rooms: noise, echo, clock skew, Doppler, sample rates. */
import { describe, expect, it } from 'vitest';
import { type Band, BAND_IDS, BANDS } from '../src/dsp/constants.ts';
import { Demodulator, type DemodulatorEvent } from '../src/dsp/demodulator.ts';
import { airtime, frameTiming, modulate } from '../src/dsp/modulator.ts';
import { encodePacket, frameSymbols, type Mode } from '../src/dsp/packet.ts';

/** Deterministic noise, so a failure is reproducible. */
function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function gaussian(random: () => number) {
  return () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
}

interface Room {
  /** White noise, dB relative to the tone power over the whole 0..fs/2 band. */
  snr?: number;
  echoes?: readonly (readonly [seconds: number, gain: number])[];
  /** Time scale: 1.0001 is a receiver clock 100 ppm off; 1.003 is a device moving at 1 m/s. */
  stretch?: number;
  level?: number;
  lead?: number;
  seed?: number;
}

function play(pcm: Float32Array, rate: number, room: Room): Float32Array {
  const { echoes = [], stretch = 1, level = 0.1, lead = 0.3, seed = 1 } = room;
  const length = Math.ceil(pcm.length * stretch + (lead + 0.3) * rate);
  const out = new Float32Array(length);
  const add = (delay: number, gain: number) => {
    if (stretch === 1) {
      const shift = Math.round((lead + delay) * rate);
      for (let n = 0; n < pcm.length && n + shift < length; n++) out[n + shift]! += gain * level * pcm[n]!;
      return;
    }
    for (let n = 0; n < length; n++) {
      const x = (n - (lead + delay) * rate) / stretch;
      // 32-point windowed sinc: linear interpolation would wreck an 18 kHz tone.
      const base = Math.floor(x);
      if (base < -4 || base > pcm.length + 4) continue;
      let sum = 0;
      for (let k = base - 15; k <= base + 16; k++) {
        const d = x - k;
        const sample = pcm[k];
        if (sample === undefined) continue;
        sum += sample * (d === 0 ? 1 : (Math.sin(Math.PI * d) / (Math.PI * d)) * (0.5 + 0.5 * Math.cos((Math.PI * d) / 16)));
      }
      out[n]! += gain * level * sum;
    }
  };
  add(0, 1);
  for (const [delay, gain] of echoes) add(delay, gain);
  if (room.snr !== undefined) {
    const noise = gaussian(rng(seed));
    const sigma = level * Math.SQRT1_2 * 10 ** (-room.snr / 20);
    for (let n = 0; n < length; n++) out[n]! += sigma * noise();
  }
  return out;
}

function receive(signal: Float32Array, band: Band, rate: number): DemodulatorEvent[] {
  const events: DemodulatorEvent[] = [];
  const demodulator = new Demodulator(band, rate, (e) => events.push(e));
  for (let i = 0; i < signal.length; i += 128) demodulator.process(signal.subarray(i, i + 128));
  return events;
}

function packetOf(events: DemodulatorEvent[]) {
  return events.find((e) => e.type === 'packet');
}

function roundTrip(text: string, band: Band, room: Room, rate = 48_000, mode: Mode = 'text') {
  const symbols = encodePacket(new TextEncoder().encode(text), mode);
  const packet = packetOf(receive(play(modulate(symbols, band, rate), rate, room), band, rate));
  return packet?.ok ? new TextDecoder().decode(packet.payload) : null;
}

const TEXT = 'WIFI:S:Legon Hall;T:WPA;P:correct-horse;;';
const ROOM_ECHO = [[0.007, 0.5], [0.013, 0.4], [0.023, 0.25], [0.041, 0.15]] as const;

describe.each(BAND_IDS)('%s band', (id) => {
  const band = BANDS[id];

  it('decodes a clean signal and reports the frame parts in order', () => {
    const symbols = encodePacket(new TextEncoder().encode(TEXT), 'wifi');
    const events = receive(play(modulate(symbols, band, 48_000), 48_000, {}), band, 48_000);
    expect(events.filter((e) => e.type === 'state').map((e) => e.state)).toEqual(['SYNC_LOCKED', 'RECEIVING', 'DECODING', 'IDLE']);
    expect(events.filter((e) => e.type === 'symbol').map((e) => e.value)).toEqual(symbols);
    expect(packetOf(events)).toMatchObject({ ok: true, mode: 'wifi', corrected: 0, eot: true });
  });

  it('decodes at 44.1 kHz', () => expect(roundTrip(TEXT, band, {}, 44_100)).toBe(TEXT));
  it('decodes UTF-8', () => expect(roundTrip('Grüße 👋 ɛte sɛn', band, {})).toBe('Grüße 👋 ɛte sɛn'));
  it('decodes a one-byte payload', () => expect(roundTrip('x', band, {})).toBe('x'));
  it('decodes a very quiet signal', () => expect(roundTrip(TEXT, band, { level: 0.0005 })).toBe(TEXT));
  it('decodes through room echo', () => expect(roundTrip(TEXT, band, { echoes: ROOM_ECHO })).toBe(TEXT));
  it('decodes through echo and noise together', () =>
    expect(roundTrip(TEXT, band, { echoes: ROOM_ECHO, snr: 0 })).toBe(TEXT));
  it('decodes through a speaker that loses 12 dB across the four tones, with echo', () => {
    const rate = 48_000;
    const symbols = encodePacket(new TextEncoder().encode(TEXT), 'text');
    const pcm = modulate(symbols, band, rate);
    const timing = frameTiming(symbols.length);
    symbols.forEach((symbol, i) => {
      const from = Math.round((timing.symbols + i * 0.04) * rate);
      for (let n = from; n < from + 0.04 * rate; n++) pcm[n]! *= 10 ** ((-4 * symbol) / 20);
    });
    const signal = play(pcm, rate, { echoes: ROOM_ECHO, snr: 10 });
    expect(packetOf(receive(signal, band, rate))).toMatchObject({ ok: true });
  });
  it('decodes with a moving device (1 m/s)', () => {
    expect(roundTrip(TEXT, band, { stretch: 1.0029 })).toBe(TEXT);
    expect(roundTrip(TEXT, band, { stretch: 1 / 1.0029 })).toBe(TEXT);
  });
  it('decodes with noise 6 dB louder than the signal, ten rooms out of ten', () => {
    for (let seed = 1; seed <= 10; seed++) expect(roundTrip('hello', band, { snr: -6, seed })).toBe('hello');
  });

  it('follows clock skew over the longest frame', () => {
    const text = 'a'.repeat(255);
    for (const ppm of [200, -200]) expect(roundTrip(text, band, { stretch: 1 + ppm / 1e6, snr: 6 })).toBe(text);
  }, 60_000);

  it('survives a 300 ms burst of loud noise', () => {
    const rate = 48_000;
    const symbols = encodePacket(new TextEncoder().encode(TEXT), 'text');
    const signal = play(modulate(symbols, band, rate), rate, {});
    const noise = gaussian(rng(7));
    for (let n = 4 * rate; n < 4.3 * rate; n++) signal[n] = 0.4 * noise();
    expect(new TextDecoder().decode(packetOf(receive(signal, band, rate))!.payload)).toBe(TEXT);
  });

  it('recovers when the microphone drops or repeats up to 50 ms mid-frame', () => {
    const rate = 48_000;
    const symbols = encodePacket(new TextEncoder().encode(TEXT), 'text');
    const signal = play(modulate(symbols, band, rate), rate, { snr: 10 });
    const timing = frameTiming(symbols.length);
    for (const ms of [5, 12, 20, 30, 40, 50])
      for (const share of [0.2, 0.5, 0.8]) {
        const at = Math.round((0.3 + timing.symbols + (timing.eot - timing.symbols) * share) * rate);
        const gap = (ms / 1000) * rate;
        const dropped = new Float32Array(signal.length - gap);
        dropped.set(signal.subarray(0, at));
        dropped.set(signal.subarray(at + gap), at);
        const repeated = new Float32Array(signal.length + gap);
        repeated.set(signal.subarray(0, at));
        repeated.set(signal.subarray(at - gap), at);
        expect(packetOf(receive(dropped, band, rate)), `dropped ${ms} ms at ${share}`).toMatchObject({ ok: true });
        expect(packetOf(receive(repeated, band, rate)), `repeated ${ms} ms at ${share}`).toMatchObject({ ok: true });
      }
  }, 120_000);

  it('recovers from three dropouts in one frame', () => {
    const rate = 48_000;
    const symbols = encodePacket(new TextEncoder().encode(TEXT), 'text');
    const timing = frameTiming(symbols.length);
    // Known limit: three gaps of nearly a whole symbol (35 to 40 ms) leave no dip to find them by, and fail the CRC.
    for (const ms of [8, 12, 16, 20]) {
      let signal = play(modulate(symbols, band, rate), rate, { snr: 10 });
      for (const share of [0.8, 0.5, 0.2]) {
        const at = Math.round((0.3 + timing.symbols + (timing.eot - timing.symbols) * share) * rate);
        const gap = (ms / 1000) * rate;
        // Alternate what really happens: audio lost, and silence inserted.
        const cut = new Float32Array(signal.length + (share === 0.5 ? gap : -gap));
        cut.set(signal.subarray(0, at));
        cut.set(signal.subarray(share === 0.5 ? at : at + gap), share === 0.5 ? at + gap : at);
        signal = cut;
      }
      expect(packetOf(receive(signal, band, rate)), `${ms} ms`).toMatchObject({ ok: true });
    }
  }, 120_000);

  it('never reports a damaged frame as good', () => {
    const rate = 48_000;
    const text = 'integrity matters';
    const pcm = modulate(encodePacket(new TextEncoder().encode(text), 'text'), band, rate);
    for (let seed = 1; seed <= 25; seed++) {
      const packet = packetOf(receive(play(pcm, rate, { snr: -15, seed }), band, rate));
      if (packet?.ok) expect(new TextDecoder().decode(packet.payload)).toBe(text);
    }
  }, 120_000);

  it('locks nothing in 60 s of plain noise', () => {
    const noise = gaussian(rng(3));
    const signal = Float32Array.from({ length: 60 * 48_000 }, () => 0.1 * noise());
    expect(receive(signal, band, 48_000)).toEqual([]);
  }, 60_000);

  it('does not lock on a steady tone or on silence', () => {
    const rate = 48_000;
    const tone = Float32Array.from({ length: 3 * rate }, (_, n) => 0.2 * Math.sin((2 * Math.PI * band.tones[1] * n) / rate));
    expect(receive(tone, band, rate).filter((e) => e.type === 'sync')).toEqual([]);
    expect(receive(new Float32Array(3 * rate), band, rate)).toEqual([]);
  });

  it('returns to idle when the sender stops mid-frame, then decodes the next frame', () => {
    const rate = 48_000;
    const pcm = modulate(encodePacket(new TextEncoder().encode(TEXT), 'text'), band, rate);
    const cut = play(pcm.subarray(0, 4 * rate), rate, { snr: 20 });
    const gap = play(new Float32Array(3 * rate), rate, { snr: 20, seed: 2 });
    const whole = play(pcm, rate, { snr: 20, seed: 3 });
    const signal = new Float32Array(cut.length + gap.length + whole.length);
    signal.set(cut);
    signal.set(gap, cut.length);
    signal.set(whole, cut.length + gap.length);
    const events = receive(signal, band, rate);
    expect(events).toContainEqual({ type: 'dropped', reason: 'lost' });
    expect(packetOf(events)).toMatchObject({ ok: true });
  });

  it('stays inside its band: clicks outside it are more than 50 dB down', () => {
    const rate = 48_000;
    const pcm = modulate(encodePacket(new TextEncoder().encode('click test'), 'text'), band, rate);
    const at = (f: number) => {
      let peak = 0;
      const c = 2 * Math.cos((2 * Math.PI * f) / rate);
      for (let start = 0; start + 2048 <= pcm.length; start += 1024) {
        let s1 = 0;
        let s2 = 0;
        for (let i = 0; i < 2048; i++) {
          const s0 = pcm[start + i]! * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / 2048)) + c * s1 - s2;
          s2 = s1;
          s1 = s0;
        }
        peak = Math.max(peak, s1 * s1 + s2 * s2 - c * s1 * s2);
      }
      return 10 * Math.log10(peak);
    };
    const inBand = at(band.tones[1]);
    const probes = id === 'ultrasonic' ? [500, 2_000, 6_000, 10_000, 14_000] : [500, 1_000, 7_000, 10_000];
    for (const f of probes) expect(at(f) - inBand).toBeLessThan(-50);
  });
});

describe('timing', () => {
  it('airtime matches the rendered length', () => {
    const symbols = encodePacket(new Uint8Array(41).fill(65), 'text');
    expect(symbols.length).toBe(frameSymbols(41));
    expect(modulate(symbols, BANDS.ultrasonic, 48_000).length / 48_000).toBeCloseTo(airtime(41), 3);
    expect(frameTiming(symbols.length).end).toBe(airtime(41));
  });

  it('runs both bands at least ten times faster than real time', () => {
    const signal = new Float32Array(10 * 48_000).fill(0.01);
    const start = performance.now();
    for (const id of BAND_IDS) receive(signal, BANDS[id], 48_000);
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});
