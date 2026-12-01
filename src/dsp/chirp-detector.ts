/**
 * Finds the sync chirp with a normalised matched filter. The band is mixed down to baseband and decimated
 * to about 4 kHz first, which makes the correlation cheap enough for the audio thread.
 */
import { type Band, CHIRP_SECONDS } from './constants.ts';
import { chirpPhase, envelope } from './modulator.ts';

const BASEBAND_RATE = 4_000;
const TAPS = 161;
/** Share of the in-band energy that must match the chirp. White noise stays well under 0.04. */
const THRESHOLD = 0.08;
/** After the threshold is crossed, look this long for a higher peak before locking. */
const PEAK_SECONDS = 0.02;
const SILENCE = 1e-12;

export interface Sync {
  /** Sample index where the chirp ends. */
  end: number;
  /** Match quality, 0 to 1. */
  quality: number;
}

function lowpass(cutoff: number, sampleRate: number): Float32Array {
  const taps = new Float32Array(TAPS);
  const middle = (TAPS - 1) / 2;
  let sum = 0;
  for (let i = 0; i < TAPS; i++) {
    const x = (2 * Math.PI * cutoff * (i - middle)) / sampleRate;
    const blackman = 0.42 - 0.5 * Math.cos((2 * Math.PI * i) / (TAPS - 1)) + 0.08 * Math.cos((4 * Math.PI * i) / (TAPS - 1));
    sum += taps[i] = (x === 0 ? 1 : Math.sin(x) / x) * blackman;
  }
  return taps.map((v) => v / sum);
}

export class ChirpDetector {
  private readonly decimation: number;
  private readonly taps: Float32Array;
  private readonly step: number;
  private readonly peakSamples: number;
  /** Histories are written twice, N apart, so the newest N values are always contiguous. */
  private readonly mixRe = new Float32Array(TAPS * 2);
  private readonly mixIm = new Float32Array(TAPS * 2);
  private readonly length: number;
  private readonly templateRe: Float32Array;
  private readonly templateIm: Float32Array;
  private readonly templateEnergy: number;
  private readonly baseRe: Float32Array;
  private readonly baseIm: Float32Array;
  private mixAt = 0;
  private baseAt = 0;
  private phase = 0;
  private energy = 0;
  private countdown: number;
  private candidate: Sync | null = null;

  constructor(band: Band, sampleRate: number) {
    const [from, to] = band.chirp;
    const centre = (from + to) / 2;
    this.decimation = Math.round(sampleRate / BASEBAND_RATE);
    this.countdown = this.decimation;
    this.taps = lowpass((to - from) / 2 + 250, sampleRate);
    this.step = (2 * Math.PI * centre) / sampleRate;
    this.peakSamples = PEAK_SECONDS * sampleRate;
    const rate = sampleRate / this.decimation;
    this.length = Math.round(CHIRP_SECONDS * rate);
    this.templateRe = new Float32Array(this.length);
    this.templateIm = new Float32Array(this.length);
    this.baseRe = new Float32Array(this.length * 2);
    this.baseIm = new Float32Array(this.length * 2);
    let energy = 0;
    for (let i = 0; i < this.length; i++) {
      // Sample i of the window is (length - 1 - i) baseband steps before the end of the chirp.
      const t = CHIRP_SECONDS - (this.length - 1 - i) / rate;
      const angle = chirpPhase(t, band.chirp) - 2 * Math.PI * centre * t;
      const gain = envelope(t, CHIRP_SECONDS);
      this.templateRe[i] = gain * Math.cos(angle);
      this.templateIm[i] = gain * Math.sin(angle);
      energy += gain * gain;
    }
    this.templateEnergy = energy;
  }

  /** Feed one sample with its running index. Returns a sync once, shortly after the chirp has ended. */
  push(sample: number, index: number): Sync | null {
    const at = this.mixAt;
    this.mixRe[at] = this.mixRe[at + TAPS] = sample * Math.cos(this.phase);
    this.mixIm[at] = this.mixIm[at + TAPS] = -sample * Math.sin(this.phase);
    this.mixAt = (at + 1) % TAPS;
    this.phase += this.step;
    if (this.phase > 2 * Math.PI) this.phase -= 2 * Math.PI;
    if (--this.countdown > 0) return null;
    this.countdown = this.decimation;

    const quality = this.correlate();
    if (quality > THRESHOLD && quality > (this.candidate?.quality ?? 0)) {
      this.candidate = { end: index - (TAPS - 1) / 2, quality };
    }
    if (this.candidate && index - (TAPS - 1) / 2 - this.candidate.end >= this.peakSamples) {
      const sync = this.candidate;
      this.candidate = null;
      return sync;
    }
    return null;
  }

  private correlate(): number {
    let re = 0;
    let im = 0;
    for (let i = 0; i < TAPS; i++) {
      re += this.taps[i]! * this.mixRe[this.mixAt + i]!;
      im += this.taps[i]! * this.mixIm[this.mixAt + i]!;
    }
    const n = this.length;
    const at = this.baseAt;
    const oldRe = this.baseRe[at]!;
    const oldIm = this.baseIm[at]!;
    this.baseRe[at] = this.baseRe[at + n] = re;
    this.baseIm[at] = this.baseIm[at + n] = im;
    this.baseAt = (at + 1) % n;
    if (this.baseAt === 0) {
      // Recompute once per window so rounding errors cannot build up.
      this.energy = 0;
      for (let i = 0; i < n; i++) this.energy += this.baseRe[i]! ** 2 + this.baseIm[i]! ** 2;
    } else {
      this.energy += this.baseRe[at]! ** 2 + this.baseIm[at]! ** 2 - oldRe * oldRe - oldIm * oldIm;
    }
    if (this.energy < SILENCE * n) return 0;

    let sumRe = 0;
    let sumIm = 0;
    for (let i = 0; i < n; i++) {
      const xr = this.baseRe[this.baseAt + i]!;
      const xi = this.baseIm[this.baseAt + i]!;
      sumRe += xr * this.templateRe[i]! + xi * this.templateIm[i]!;
      sumIm += xi * this.templateRe[i]! - xr * this.templateIm[i]!;
    }
    return (sumRe * sumRe + sumIm * sumIm) / (this.energy * this.templateEnergy);
  }
}
