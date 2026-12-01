/** Symbols to PCM. Pure, so the same waveform can be tested without a browser. */
import {
  type Band, CHIRP_SECONDS, EOT_SECONDS, GUARD_SECONDS, LEAD_SECONDS, RAMP_SECONDS, SYMBOL_SECONDS, TAIL_SECONDS,
} from './constants.ts';
import { frameSymbols } from './packet.ts';

export interface FrameTiming {
  chirp: number;
  /** Start of the first symbol. */
  symbols: number;
  eot: number;
  end: number;
}

/** Start of each part of the frame, in seconds. */
export function frameTiming(symbolCount: number): FrameTiming {
  const symbols = LEAD_SECONDS + CHIRP_SECONDS + GUARD_SECONDS;
  const eot = symbols + symbolCount * SYMBOL_SECONDS;
  return { chirp: LEAD_SECONDS, symbols, eot, end: eot + EOT_SECONDS + TAIL_SECONDS };
}

/** How long a payload takes to play. */
export const airtime = (payloadBytes: number) => frameTiming(frameSymbols(payloadBytes)).end;

/** Raised-cosine (Hann) edges, flat in between. t and duration in seconds. */
export function envelope(t: number, duration: number): number {
  const edge = Math.min(t, duration - t);
  if (edge <= 0) return 0;
  return edge >= RAMP_SECONDS ? 1 : 0.5 - 0.5 * Math.cos((Math.PI * edge) / RAMP_SECONDS);
}

/** Phase of the linear sync sweep at time t, in radians. */
export function chirpPhase(t: number, [from, to]: readonly [number, number]): number {
  return 2 * Math.PI * (from * t + ((to - from) * t * t) / (2 * CHIRP_SECONDS));
}

export function modulate(symbols: readonly number[], band: Band, sampleRate: number): Float32Array<ArrayBuffer> {
  const timing = frameTiming(symbols.length);
  const pcm = new Float32Array(Math.ceil(timing.end * sampleRate));
  const write = (start: number, duration: number, phase: (t: number) => number) => {
    const last = Math.min(pcm.length - 1, Math.ceil((start + duration) * sampleRate));
    for (let n = Math.ceil(start * sampleRate); n <= last; n++) {
      const t = n / sampleRate - start;
      pcm[n]! += envelope(t, duration) * Math.sin(phase(t));
    }
  };
  write(timing.chirp, CHIRP_SECONDS, (t) => chirpPhase(t, band.chirp));
  symbols.forEach((symbol, i) => {
    const frequency = band.tones[symbol]!;
    write(timing.symbols + i * SYMBOL_SECONDS, SYMBOL_SECONDS, (t) => 2 * Math.PI * frequency * t);
  });
  write(timing.eot, EOT_SECONDS, (t) => 2 * Math.PI * band.eot * t);
  return pcm;
}
