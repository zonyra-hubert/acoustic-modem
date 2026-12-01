/** Wire-level parameters. Sender and receiver must agree on every value in this file. */

export const RENDER_SAMPLE_RATE = 48_000;

export const CHIRP_SECONDS = 0.15;
/** Silence after the chirp so its echoes fade before the first symbol. */
export const GUARD_SECONDS = 0.04;
export const SYMBOL_SECONDS = 0.04;
export const EOT_SECONDS = 0.1;
/** Raised-cosine ramp on both ends of every burst; without it speakers click. */
export const RAMP_SECONDS = 0.005;
/** Silence around the frame: audio hardware often swallows the first few milliseconds. */
export const LEAD_SECONDS = 0.06;
export const TAIL_SECONDS = 0.06;

/** Gain on playback; below 1 so small speakers do not clip. */
export const OUTPUT_GAIN = 0.85;

export const BITS_PER_SYMBOL = 2;
export const HEADER_BYTES = 2;
export const CRC_BYTES = 2;
export const MAX_PAYLOAD_BYTES = 255;

export type BandId = 'ultrasonic' | 'audible';

export interface Band {
  id: BandId;
  /** Sync sweep, start and end in Hz. */
  chirp: readonly [number, number];
  /** Tone for symbol 00, 01, 10, 11. */
  tones: readonly [number, number, number, number];
  eot: number;
  /** Frequency range shown on screen. */
  view: readonly [number, number];
}

export const BANDS: Record<BandId, Band> = {
  ultrasonic: {
    id: 'ultrasonic',
    chirp: [17_000, 20_000],
    tones: [17_750, 18_000, 18_250, 18_500],
    eot: 19_000,
    view: [17_000, 20_000],
  },
  audible: {
    id: 'audible',
    chirp: [2_000, 4_500],
    tones: [2_750, 3_000, 3_250, 3_500],
    eot: 4_000,
    view: [2_000, 4_500],
  },
};

export const BAND_IDS: readonly BandId[] = ['ultrasonic', 'audible'];
