/** Audio thread: one demodulator per band, fed by one bandpass-filtered input each. */
import { BAND_IDS, BANDS, type BandId } from './constants.ts';
import { Demodulator, type DemodulatorEvent } from './demodulator.ts';

// The DOM typings do not cover the worklet scope.
declare const sampleRate: number;
declare function registerProcessor(name: string, processor: unknown): void;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}

export type ReceiverEvent = DemodulatorEvent & { band: BandId };

const SILENCE = new Float32Array(128);

class ModemProcessor extends AudioWorkletProcessor {
  private running = true;
  private readonly demodulators = BAND_IDS.map(
    (band) => new Demodulator(BANDS[band], sampleRate, (event) => this.port.postMessage({ ...event, band })),
  );

  constructor() {
    super();
    this.port.onmessage = (e: MessageEvent) => {
      if (e.data === 'stop') this.running = false;
    };
  }

  process(inputs: Float32Array[][]): boolean {
    // A disconnected input has no channels; silence keeps both clocks running.
    this.demodulators.forEach((d, i) => d.process(inputs[i]?.[0] ?? SILENCE));
    return this.running;
  }
}

registerProcessor('modem-receiver', ModemProcessor);
