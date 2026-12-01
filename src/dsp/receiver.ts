/** Microphone (or any audio node) to decoded packets. */
import { audioContext } from './audio.ts';
import { BAND_IDS, BANDS } from './constants.ts';
import type { ReceiverEvent } from './worklet-processor.ts';
import workletUrl from './worklet-processor.ts?worker&url';

export type { ReceiverEvent };

export interface Receiver {
  analyser: AnalyserNode;
  /** Processing the browser left on although it was asked not to. It can wipe out the ultrasonic band. */
  forcedProcessing: string[];
  stop: () => void;
}

const loaded = new WeakMap<AudioContext, Promise<void>>();

async function openMicrophone(context: AudioContext) {
  if (!navigator.mediaDevices?.getUserMedia) throw new DOMException('Needs HTTPS or localhost', 'SecurityError');
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1, sampleRate: 48_000 },
  });
  const track = stream.getAudioTracks()[0]!;
  const settings = track.getSettings();
  const forced = [
    settings.echoCancellation && 'echo cancellation',
    settings.noiseSuppression && 'noise suppression',
    settings.autoGainControl && 'automatic gain',
  ].filter((name): name is string => Boolean(name));
  return { stream, track, forced, node: new MediaStreamAudioSourceNode(context, { mediaStream: stream }) };
}

/**
 * Starts listening on both bands at once, so the receiver never has to know which one the sender chose.
 * Without `source` it opens the microphone; `onEnded` fires if the microphone is unplugged or revoked.
 */
export async function startReceiver(
  onEvent: (event: ReceiverEvent) => void,
  { source, onEnded }: { source?: AudioNode; onEnded?: () => void } = {},
): Promise<Receiver> {
  const context = await audioContext();
  if (!loaded.has(context)) {
    const loading = context.audioWorklet.addModule(workletUrl);
    loaded.set(context, loading);
    loading.catch(() => loaded.delete(context));
  }
  await loaded.get(context);

  const mic = source ? null : await openMicrophone(context);
  const input = source ?? mic!.node;
  const analyser = new AnalyserNode(context, { fftSize: 4096, smoothingTimeConstant: 0 });
  input.connect(analyser);
  const worklet = new AudioWorkletNode(context, 'modem-receiver', {
    numberOfInputs: BAND_IDS.length,
    numberOfOutputs: 1,
    channelCount: 1,
    channelCountMode: 'explicit',
  });
  const filters = BAND_IDS.map((id, i) => {
    const [low, high] = BANDS[id].chirp;
    const frequency = Math.sqrt(low * high);
    // Wide enough to pass the whole chirp; it only has to keep voices and rumble out.
    const filter = new BiquadFilterNode(context, { type: 'bandpass', frequency, Q: frequency / ((high - low) * 1.5) });
    input.connect(filter).connect(worklet, 0, i);
    return filter;
  });
  worklet.port.onmessage = (e: MessageEvent<ReceiverEvent>) => onEvent(e.data);
  // The output is silent; browsers only run nodes that lead to the destination.
  const sink = new GainNode(context, { gain: 0 });
  worklet.connect(sink).connect(context.destination);

  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    worklet.port.onmessage = null;
    worklet.port.postMessage('stop');
    for (const filter of filters) {
      input.disconnect(filter);
      filter.disconnect();
    }
    input.disconnect(analyser);
    worklet.disconnect();
    sink.disconnect();
    mic?.stream.getTracks().forEach((t) => t.stop());
  };
  if (mic) {
    mic.track.onended = () => {
      stop();
      onEnded?.();
    };
  }
  return { analyser, forcedProcessing: mic?.forced ?? [], stop };
}

export function microphoneError(error: unknown): string {
  switch (error instanceof DOMException ? error.name : '') {
    case 'NotAllowedError':
      return 'Microphone access is blocked. Allow it in the browser’s site settings, then start again.';
    case 'NotFoundError':
      return 'No microphone found. Connect one, then start again.';
    case 'NotReadableError':
      return 'Another app is using the microphone. Close it, then start again.';
    case 'SecurityError':
      return 'Browsers only allow the microphone over HTTPS or on localhost.';
    default:
      return `Could not start listening: ${error instanceof Error ? error.message : String(error)}`;
  }
}
