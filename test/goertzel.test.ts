import { describe, expect, it } from 'vitest';
import { goertzelCoefficient, goertzelPower } from '../src/dsp/goertzel.ts';

const tone = (f: number, amplitude: number, length: number, rate: number) =>
  Float32Array.from({ length }, (_, n) => amplitude * Math.sin((2 * Math.PI * f * n) / rate + 0.7));

describe('goertzel', () => {
  it('returns the squared amplitude at the tone, at 44.1 and 48 kHz', () => {
    for (const rate of [44_100, 48_000]) {
      const samples = tone(18_000, 0.5, Math.round(rate * 0.04), rate);
      expect(goertzelPower(samples, goertzelCoefficient(18_000, rate))).toBeCloseTo(0.25, 2);
    }
  });

  it('rejects every other tone by more than 30 dB in an 8 ms slice', () => {
    const samples = tone(18_000, 1, 384, 48_000);
    const power = (f: number) => goertzelPower(samples, goertzelCoefficient(f, 48_000));
    for (const f of [17_750, 18_250, 18_500]) expect(10 * Math.log10(power(18_000) / (power(f) + 1e-12))).toBeGreaterThan(30);
  });

  it('measures a slice inside a longer buffer', () => {
    const samples = new Float32Array(1000);
    samples.set(tone(3_000, 1, 480, 48_000), 200);
    expect(goertzelPower(samples, goertzelCoefficient(3_000, 48_000), 200, 480)).toBeCloseTo(1, 1);
    expect(goertzelPower(samples, goertzelCoefficient(3_000, 48_000), 720, 200)).toBe(0);
  });
});
