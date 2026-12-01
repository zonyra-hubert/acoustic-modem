/** PCM to packets for one band: sync, symbol clock, tone decisions, decoding. Runs on the audio thread. */
import { type Band, BITS_PER_SYMBOL, CHIRP_SECONDS, EOT_SECONDS, GUARD_SECONDS, SYMBOL_SECONDS } from './constants.ts';
import { ChirpDetector, type Sync } from './chirp-detector.ts';
import { goertzelCoefficient, goertzelPower } from './goertzel.ts';
import { decodeBody, decodeHeader, frameSymbols, type Header, HEADER_SYMBOLS, MAX_SUSPECTS, type Mode, recoverSlip, softBits } from './packet.ts';

/** The middle of the symbol that is measured: past the previous tone's echo, clear of the ramps. */
const MEASURE_START = 0.005;
/**
 * Short slices summed by power keep the detector wide enough to survive Doppler from a moving hand.
 * 8 ms puts the other tones (multiples of 250 Hz away) on exact nulls, so a loud tone cannot mask a quiet one.
 */
const SLICES = 4;
const SLICE_SECONDS = 0.008;
/** Symbol clock tracking: compares the tone this much earlier and later. */
const TRACK_OFFSET = 0.008;
const TRACK_GAIN = 0.12;
const TRACK_LIMIT = 0.03;
/**
 * Weight of each decided symbol in the running gain of its tone, and the range gains may span (power, 20 dB).
 * Small speakers lose 10 dB or more across the band, so without gains the echo of a loud tone beats a quiet one.
 */
const GAIN_WEIGHT = 0.1;
const GAIN_RANGE = 0.01;
/**
 * After an audio dropout the symbol clock is off by up to half a symbol. When the last few symbols are this much
 * less clear than the frame so far, search the offsets around them for the one that is clear again.
 */
const REALIGN_SYMBOLS = 3;
const REALIGN_DB = 8;
const REALIGN_STEP = 0.004;
const REALIGN_STEPS = 5;
/** Dips closer together than this count as one dropout. */
const SUSPECT_SPACING = 5;
/** Symbols kept past the end of the frame, for recoverSlip. They overlap the end tone. */
const EXTRA_SYMBOLS = 2;
/** Give up when the tones have not stood out for this many symbols. */
const LOST_SYMBOLS = 25;
const LOST_DB = 5;
const BUFFER = 1 << 16;

export type State = 'IDLE' | 'SYNC_LOCKED' | 'RECEIVING' | 'DECODING';

export type DemodulatorEvent =
  | { type: 'state'; state: State }
  | { type: 'sync'; quality: number }
  | { type: 'header'; mode: Mode; length: number; symbols: number }
  | { type: 'symbol'; index: number; value: number; snr: number }
  | { type: 'packet'; ok: boolean; mode: Mode; payload: Uint8Array; corrected: number; snr: number; eot: boolean }
  | { type: 'dropped'; reason: 'header' | 'lost' };

const average = (values: readonly number[]) => values.reduce((a, b) => a + b, 0) / values.length;
const median = (values: readonly number[]) => [...values].sort((a, b) => a - b)[values.length >> 1] ?? 0;

/** How far one tone stands out from the other three, in dB. Without `value`, the loudest one. */
function clarity(powers: number[], value = powers.indexOf(Math.max(...powers))): number {
  const others = (powers.reduce((a, b) => a + b, 0) - powers[value]!) / 3;
  return 10 * Math.log10((powers[value]! + 1e-20) / (others + 1e-20));
}

export class Demodulator {
  private readonly detector: ChirpDetector;
  private readonly coefficients: number[];
  private readonly eotCoefficient: number;
  private readonly ring = new Float32Array(BUFFER);
  private readonly scratch: Float32Array;
  private readonly symbolSamples: number;
  private total = 0;
  private state: State = 'IDLE';
  private quality = 0;
  private next = 0;
  private drift = 0;
  /** Expected power of each tone, first measured as the chirp sweeps past it. */
  private gains = [1, 1, 1, 1];
  private soft: number[] = [];
  private values: number[] = [];
  private snrs: number[] = [];
  /** Like snrs, but with the channel's own unevenness taken out, so a dip means something went wrong. */
  private clear: number[] = [];
  private header: Header | null = null;
  private symbolCount = HEADER_SYMBOLS;

  private readonly band: Band;
  private readonly sampleRate: number;
  private readonly emit: (event: DemodulatorEvent) => void;

  constructor(band: Band, sampleRate: number, emit: (event: DemodulatorEvent) => void) {
    this.band = band;
    this.sampleRate = sampleRate;
    this.emit = emit;
    this.detector = new ChirpDetector(band, sampleRate);
    this.coefficients = band.tones.map((f) => goertzelCoefficient(f, sampleRate));
    this.eotCoefficient = goertzelCoefficient(band.eot, sampleRate);
    this.symbolSamples = SYMBOL_SECONDS * sampleRate;
    this.scratch = new Float32Array(Math.ceil(EOT_SECONDS * sampleRate));
  }

  process(block: Float32Array): void {
    for (let i = 0; i < block.length; i++) {
      const sample = block[i]!;
      this.ring[this.total & (BUFFER - 1)] = sample;
      this.total++;
      const sync = this.detector.push(sample, this.total);
      if (sync) this.lock(sync);
    }
    // Symbols are read from the ring, late enough that the early/late windows around them are complete.
    const margin = TRACK_OFFSET * this.sampleRate;
    while (this.state === 'SYNC_LOCKED' || this.state === 'RECEIVING') {
      if (this.total < this.next + this.symbolSamples + margin) return;
      this.readSymbol();
    }
    if (this.state === 'DECODING' && this.total >= this.next + EOT_SECONDS * this.sampleRate) this.finish();
  }

  private setState(state: State): void {
    if (state === this.state) return;
    this.state = state;
    this.emit({ type: 'state', state });
  }

  private lock(sync: Sync): void {
    // A weaker echo must not restart a frame that is already being read.
    if (this.state !== 'IDLE' && this.header && sync.quality < this.quality * 0.6) return;
    this.quality = sync.quality;
    this.next = sync.end + GUARD_SECONDS * this.sampleRate;
    this.drift = 0;
    this.soft = [];
    this.values = [];
    this.snrs = [];
    this.clear = [];
    this.header = null;
    this.symbolCount = HEADER_SYMBOLS;
    this.measureGains(sync.end);
    this.state = 'IDLE';
    this.emit({ type: 'sync', quality: sync.quality });
    this.setState('SYNC_LOCKED');
  }

  private measureGains(chirpEnd: number): void {
    const [from, to] = this.band.chirp;
    const length = Math.round(SLICE_SECONDS * this.sampleRate);
    this.gains = this.band.tones.map((frequency, i) => {
      const beforeEnd = ((to - frequency) / (to - from)) * CHIRP_SECONDS * this.sampleRate;
      return SLICES * this.power(chirpEnd - beforeEnd - length / 2, length, this.coefficients[i]!);
    });
  }

  /** Copies samples [start, start + length) out of the ring. */
  private load(start: number, length: number): Float32Array {
    const from = Math.round(start);
    for (let i = 0; i < length; i++) this.scratch[i] = this.ring[(from + i) & (BUFFER - 1)]!;
    return this.scratch;
  }

  private power(start: number, length: number, coefficient: number): number {
    return goertzelPower(this.load(start, length), coefficient, 0, length);
  }

  /** Power of each tone in the symbol that starts at `start`, raw and relative to what the channel lets through. */
  private measure(start: number): { powers: number[]; equalised: number[] } {
    const slice = Math.round(SLICE_SECONDS * this.sampleRate);
    const samples = this.load(start + MEASURE_START * this.sampleRate, slice * SLICES);
    const powers = this.coefficients.map((c) => {
      let sum = 0;
      for (let k = 0; k < SLICES; k++) sum += goertzelPower(samples, c, k * slice, slice);
      return sum;
    });
    const floor = Math.max(...this.gains) * GAIN_RANGE + 1e-20;
    return { powers, equalised: powers.map((p, i) => p / Math.max(this.gains[i]!, floor)) };
  }

  private readSymbol(): void {
    const { powers, equalised } = this.measure(this.next);
    let value = 0;
    for (let i = 1; i < 4; i++) if (equalised[i]! > equalised[value]!) value = i;
    this.gains[value]! += GAIN_WEIGHT * (powers[value]! - this.gains[value]!);
    const snr = clarity(powers, value);

    this.soft.push(...softBits(equalised));
    this.values.push(value);
    this.snrs.push(snr);
    this.clear.push(clarity(equalised, value));
    this.next += this.symbolSamples;
    if (!this.realign()) this.track();

    const index = this.values.length - 1;
    this.emit({ type: 'symbol', index, value, snr });

    const recent = this.snrs.slice(-LOST_SYMBOLS);
    if (recent.length === LOST_SYMBOLS && recent.reduce((a, b) => a + b, 0) / LOST_SYMBOLS < LOST_DB) {
      this.drop('lost');
      return;
    }
    if (this.values.length === HEADER_SYMBOLS) {
      this.header = decodeHeader(this.soft);
      if (!this.header) {
        this.drop('header');
        return;
      }
      this.symbolCount = frameSymbols(this.header.length);
      this.emit({ type: 'header', mode: this.header.mode, length: this.header.length, symbols: this.symbolCount });
      this.setState('RECEIVING');
    }
    if (this.values.length === this.symbolCount) this.setState('DECODING');
  }

  /** Jumps to the clearest symbol boundary after a dropout. True when it moved the clock. */
  private realign(): boolean {
    const n = this.clear.length;
    if (n < REALIGN_SYMBOLS * 2) return false;
    // All of them, not their mean: one bad symbol is a click, and the ones before a dropout fit the old clock.
    const now = Math.max(...this.clear.slice(n - REALIGN_SYMBOLS));
    if (median(this.clear.slice(0, n - REALIGN_SYMBOLS)) - now < REALIGN_DB) return false;
    let best = 0;
    let bestClear = now + REALIGN_DB / 2;
    for (let step = -REALIGN_STEPS; step <= REALIGN_STEPS; step++) {
      // Shifting later would read samples that have not arrived, so every candidate starts one symbol back.
      const offset = step * REALIGN_STEP * this.sampleRate;
      const candidates = Array.from({ length: REALIGN_SYMBOLS - 1 }, (_, i) =>
        clarity(this.measure(this.next - (i + 2) * this.symbolSamples + offset).equalised),
      );
      if (average(candidates) > bestClear) {
        bestClear = average(candidates);
        best = offset;
      }
    }
    this.next += best;
    return best !== 0;
  }

  /** Body symbols that were much less clear than the rest, worst first, at most one per neighbourhood. */
  private suspects(): number[] {
    const body = this.clear.slice(HEADER_SYMBOLS);
    const limit = median(body) - REALIGN_DB / 2;
    const found: number[] = [];
    for (const i of body.map((_, i) => i).sort((a, b) => body[a]! - body[b]!)) {
      if (body[i]! > limit || found.length === MAX_SUSPECTS) break;
      if (found.every((f) => Math.abs(f - i) > SUSPECT_SPACING)) found.push(i);
    }
    return found;
  }

  /** Early/late gate on the previous symbol, whose neighbours are both known by now. Follows clock skew between devices. */
  private track(): void {
    const n = this.values.length;
    if (n < 3) return;
    const value = this.values[n - 2]!;
    if (this.values[n - 3] === value || this.values[n - 1] === value) return;
    const start = this.next - 2 * this.symbolSamples;
    const offset = TRACK_OFFSET * this.sampleRate;
    const length = Math.round(this.symbolSamples);
    const early = this.power(start - offset, length, this.coefficients[value]!);
    const late = this.power(start + offset, length, this.coefficients[value]!);
    const error = (late - early) / (late + early + 1e-20);
    const limit = TRACK_LIMIT * this.sampleRate;
    const before = this.drift;
    this.drift = Math.max(-limit, Math.min(limit, before + TRACK_GAIN * error * offset));
    this.next += this.drift - before;
  }

  private drop(reason: 'header' | 'lost'): void {
    this.emit({ type: 'dropped', reason });
    this.setState('IDLE');
  }

  private finish(): void {
    const length = Math.round(EOT_SECONDS * this.sampleRate * 0.6);
    const start = this.next + EOT_SECONDS * this.sampleRate * 0.2;
    const eotPower = this.power(start, length, this.eotCoefficient);
    const loudest = Math.max(...this.coefficients.map((c) => this.power(start, length, c)));
    const header = this.header!;
    const soft = this.soft.slice(HEADER_SYMBOLS * BITS_PER_SYMBOL);
    let body = decodeBody(soft, header);
    if (!body.ok) {
      // If audio was repeated, the last symbols sit where the end tone should be.
      const extra = Array.from({ length: EXTRA_SYMBOLS }, (_, i) => softBits(this.measure(this.next + i * this.symbolSamples).equalised));
      body = recoverSlip([...soft, ...extra.flat()], header, this.suspects()) ?? body;
    }
    this.emit({
      type: 'packet',
      ok: body.ok,
      mode: header.mode,
      payload: body.payload,
      corrected: header.flipped + body.flipped,
      snr: this.snrs.reduce((a, b) => a + b, 0) / this.snrs.length,
      eot: eotPower > 4 * loudest,
    });
    this.header = null;
    this.setState('IDLE');
  }
}
