/** Text to sound: renders the frame offline, then plays it. */
import { audioContext } from './audio.ts';
import { BANDS, type BandId, OUTPUT_GAIN, RENDER_SAMPLE_RATE } from './constants.ts';
import { modulate } from './modulator.ts';
import { encodePacket, type Mode } from './packet.ts';

export interface Frame {
  symbols: number[];
  buffer: AudioBuffer;
}

export async function renderFrame(payload: string | Uint8Array, mode: Mode, bandId: BandId): Promise<Frame> {
  const band = BANDS[bandId];
  const symbols = encodePacket(typeof payload === 'string' ? new TextEncoder().encode(payload) : payload, mode);
  const pcm = modulate(symbols, band, RENDER_SAMPLE_RATE);
  const offline = new OfflineAudioContext(1, pcm.length, RENDER_SAMPLE_RATE);
  const buffer = offline.createBuffer(1, pcm.length, RENDER_SAMPLE_RATE);
  buffer.copyToChannel(pcm, 0);
  const source = new AudioBufferSourceNode(offline, { buffer });
  // The ramps already keep clicks 50 dB down; the highpass removes what is left below the band.
  const highpass = new BiquadFilterNode(offline, { type: 'highpass', frequency: band.chirp[0] * 0.7, Q: Math.SQRT1_2 });
  source.connect(highpass).connect(offline.destination);
  source.start();
  return { symbols, buffer: await offline.startRendering() };
}

export interface Playback {
  /** Resolves true when the frame has played to the end, false when stopped. */
  done: Promise<boolean>;
  stop: () => void;
  analyser: AnalyserNode;
}

/** Plays a frame. Pass a destination to route it somewhere other than the speaker. */
export async function play(frame: Frame, onProgress: (seconds: number) => void, destination?: AudioNode): Promise<Playback> {
  const context = await audioContext();
  const source = new AudioBufferSourceNode(context, { buffer: frame.buffer });
  const gain = new GainNode(context, { gain: OUTPUT_GAIN });
  const analyser = new AnalyserNode(context, { fftSize: 4096, smoothingTimeConstant: 0 });
  source.connect(gain).connect(destination ?? context.destination);
  gain.connect(analyser);

  const startAt = context.currentTime + 0.05;
  const latency = destination ? 0 : context.outputLatency || context.baseLatency || 0;
  let raf = 0;
  let stopped = false;
  const tick = () => {
    onProgress(Math.max(0, Math.min(frame.buffer.duration, context.currentTime - startAt - latency)));
    raf = requestAnimationFrame(tick);
  };
  const done = new Promise<boolean>((resolve) => {
    source.onended = () => {
      cancelAnimationFrame(raf);
      if (!stopped) onProgress(frame.buffer.duration);
      source.disconnect();
      gain.disconnect();
      resolve(!stopped);
    };
  });
  source.start(startAt);
  raf = requestAnimationFrame(tick);
  const stop = () => {
    stopped = true;
    source.stop();
  };
  return { done, stop, analyser };
}
