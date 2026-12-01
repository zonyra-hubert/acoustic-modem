import { RENDER_SAMPLE_RATE } from './constants.ts';

let context: AudioContext | null = null;

/** The one AudioContext of the app. Call from a click: browsers keep it suspended otherwise. */
export async function audioContext(): Promise<AudioContext> {
  context ??= new AudioContext({ sampleRate: RENDER_SAMPLE_RATE, latencyHint: 'interactive' });
  if (context.state !== 'running') await context.resume();
  return context;
}
