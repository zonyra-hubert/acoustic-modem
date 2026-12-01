/** Pairs two devices by sound, then connects them directly with WebRTC. No server is involved at any point. */
import { type BandId, CHIRP_SECONDS } from '../dsp/constants.ts';
import { airtime } from '../dsp/modulator.ts';
import type { Mode } from '../dsp/packet.ts';
import { microphoneError, type Receiver, startReceiver } from '../dsp/receiver.ts';
import { play, renderFrame } from '../dsp/transmitter.ts';
import { buildSdp, codeTag, decodeCode, encodeCode, type Endpoint, parseSdp, sameBytes } from './pairing.ts';
import { Inbox, shortCode, TransferError, type Wire } from './transfer.ts';

const ATTEMPTS = 3;
/** The reply takes about 20 s to play. */
const REPLY_SECONDS = 12 + airtime(75);
const CONNECT_SECONDS = 20;
/** The receiver waits through a whole retry by the sender, which may not have heard its reply. */
const RETRY_SECONDS = REPLY_SECONDS + airtime(75) + CONNECT_SECONDS;
const GATHER_SECONDS = 3;
const BUFFER_HIGH = 4 * 1024 * 1024;
const BUFFER_LOW = 1024 * 1024;
/** Lets the echo of a code die down before the reply starts. */
const REPLY_DELAY_SECONDS = CHIRP_SECONDS * 3;

export type Stage =
  | { kind: 'playing'; attempt: number; progress: number }
  | { kind: 'listening' }
  /** A code is arriving: 0 to 1. */
  | { kind: 'hearing'; progress: number }
  | { kind: 'damaged' }
  | { kind: 'connecting' };

export interface Link {
  wire: Wire;
  inbox: Inbox;
  /** The digits both screens show. */
  code: string;
  close: () => void;
}

interface Options {
  signal: AbortSignal;
  onStage: (stage: Stage) => void;
}

interface Heard {
  payload: Uint8Array;
  band: BandId;
}

const aborted = () => new DOMException('Cancelled', 'AbortError');

function wait(seconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(aborted());
    const cancel = () => {
      clearTimeout(timer);
      reject(aborted());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, seconds * 1000);
    signal.addEventListener('abort', cancel, { once: true });
  });
}

/** The microphone as a source of connection codes. */
class Ear {
  private waiting: { mode: Mode; accept: (payload: Uint8Array) => boolean; resolve: (heard: Heard) => void } | null = null;
  private receiver: Receiver | null = null;
  private symbols = 0;
  private lost!: (error: Error) => void;
  /** Rejects when the microphone goes away. */
  readonly failure = new Promise<never>((_, reject) => (this.lost = reject));
  private readonly onStage: (stage: Stage) => void;
  /** While we play, the microphone hears us: no point in reporting that. */
  muted = false;

  constructor(onStage: (stage: Stage) => void) {
    this.onStage = onStage;
    this.failure.catch(() => {});
  }

  async open(): Promise<void> {
    try {
      this.receiver = await startReceiver((event) => {
        if (event.type === 'header') this.symbols = event.mode === this.waiting?.mode ? event.symbols : 0;
        else if (event.type === 'symbol' && this.symbols > 0 && this.waiting && !this.muted) {
          this.onStage({ kind: 'hearing', progress: (event.index + 1) / this.symbols });
        } else if (event.type === 'dropped' && this.symbols > 0 && !this.muted) this.onStage({ kind: 'damaged' });
        else if (event.type === 'packet') {
          const expected = event.mode === this.waiting?.mode;
          if (!event.ok) {
            if (expected && !this.muted) this.onStage({ kind: 'damaged' });
          } else if (expected && this.waiting!.accept(event.payload)) {
            const { resolve } = this.waiting!;
            this.waiting = null;
            resolve({ payload: event.payload, band: event.band });
          }
        }
        if (event.type === 'packet' || event.type === 'dropped') this.symbols = 0;
      }, { onEnded: () => this.lost(new TransferError('The microphone was disconnected or its access was removed.')) });
    } catch (error) {
      throw new TransferError(microphoneError(error));
    }
  }

  hear(mode: Mode, accept: (payload: Uint8Array) => boolean): Promise<Heard> {
    return new Promise((resolve) => (this.waiting = { mode, accept, resolve }));
  }

  close(): void {
    this.waiting = null;
    this.receiver?.stop();
  }
}

async function playCode(code: Uint8Array, mode: Mode, band: BandId, ear: Ear, signal: AbortSignal, onProgress: (p: number) => void): Promise<void> {
  const frame = await renderFrame(code, mode, band);
  if (signal.aborted) throw aborted();
  ear.muted = true;
  const playback = await play(frame, (s) => onProgress(s / frame.buffer.duration));
  signal.addEventListener('abort', playback.stop, { once: true });
  if (signal.aborted) playback.stop();
  const finished = await playback.done;
  signal.removeEventListener('abort', playback.stop);
  ear.muted = false;
  if (!finished) throw aborted();
}

/**
 * One end of the connection, described but not yet connecting. Both devices make an offer and later treat the
 * other's as its answer, so neither starts (and times out) while a code is still being played.
 */
class Peer {
  readonly inbox = new Inbox();
  readonly wire: Wire;
  local!: Endpoint;
  private readonly connection = new RTCPeerConnection({ iceServers: [] });
  private readonly channel = this.connection.createDataChannel('files', { negotiated: true, id: 0 });
  private closed = false;

  constructor() {
    const { channel, connection, inbox } = this;
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = BUFFER_LOW;
    channel.onmessage = (e: MessageEvent<string | ArrayBuffer>) => inbox.push(e.data);
    channel.onclose = () => inbox.fail(new TransferError('The other device disconnected.'));
    connection.addEventListener('connectionstatechange', () => {
      if (connection.connectionState === 'failed' && channel.readyState === 'open') {
        inbox.fail(new TransferError('The connection was lost. Check that both devices are still on the same network.'));
      }
    });
    this.wire = {
      send: (data) => {
        if (channel.readyState !== 'open') throw new TransferError('The other device disconnected.');
        if (typeof data === 'string') channel.send(data);
        else channel.send(data);
      },
      ready: () => {
        if (channel.bufferedAmount < BUFFER_HIGH) return Promise.resolve();
        return Promise.race([
          new Promise<void>((resolve) => channel.addEventListener('bufferedamountlow', () => resolve(), { once: true })),
          inbox.failure,
        ]);
      },
    };
  }

  /** Call with the microphone open: browsers hide local addresses from pages without one. */
  async describe(): Promise<void> {
    const { connection } = this;
    await connection.setLocalDescription();
    await new Promise<void>((resolve) => {
      if (connection.iceGatheringState === 'complete') return resolve();
      const timer = setTimeout(resolve, GATHER_SECONDS * 1000);
      connection.addEventListener('icegatheringstatechange', () => {
        if (connection.iceGatheringState !== 'complete') return;
        clearTimeout(timer);
        resolve();
      });
    });
    this.local = parseSdp(connection.localDescription!.sdp);
    if (this.local.candidates.length === 0) {
      throw new TransferError('This device is not on a network. Join the same Wi-Fi or hotspot as the other device. It does not need internet.');
    }
  }

  async connect(remote: Endpoint, role: 'sender' | 'receiver', seconds: number, signal: AbortSignal): Promise<void> {
    await this.connection.setRemoteDescription({ type: 'answer', sdp: buildSdp(remote, role === 'sender' ? 'active' : 'passive') });
    const opened = this.channel.readyState === 'open'
      ? Promise.resolve(true)
      : new Promise<true>((resolve) => this.channel.addEventListener('open', () => resolve(true), { once: true }));
    if (!(await Promise.race([opened, wait(seconds, signal).then(() => false)]))) {
      throw new TransferError('The devices heard each other, but the network keeps them apart. Put both on the same Wi-Fi, or use one phone’s hotspot. Campus and guest Wi-Fi often block this.');
    }
  }

  close = (): void => {
    if (this.closed) return;
    this.closed = true;
    this.inbox.fail(aborted());
    this.channel.close();
    this.connection.close();
  };
}

async function finish(peer: Peer, remote: Endpoint, role: 'sender' | 'receiver', signal: AbortSignal): Promise<Link> {
  const code = await Promise.race([
    shortCode(role, peer.wire, peer.inbox, peer.local.fingerprint, remote.fingerprint),
    wait(CONNECT_SECONDS, signal).then((): never => {
      throw new TransferError('The other device connected but did not respond.');
    }),
  ]);
  return { wire: peer.wire, inbox: peer.inbox, code, close: peer.close };
}

/** Plays this device's code, repeating it until the other device replies. */
export async function pairAsSender(band: BandId, { signal: cancel, onStage }: Options): Promise<Link> {
  // Ends with the pairing as well, so no sound or timer outlives it.
  const over = new AbortController();
  const signal = AbortSignal.any([cancel, over.signal]);
  const ear = new Ear(onStage);
  let peer: Peer | null = null;
  try {
    await ear.open();
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      // A fresh connection each time: if a reply was lost, the other device has already started a handshake with the
      // old one, and what is left of it would clash with the next.
      peer?.close();
      peer = new Peer();
      await peer.describe();
      const offer = encodeCode(peer.local);
      const tag = await codeTag(offer);
      // Listen before the code ends, in case the reply is quick.
      const reply = ear.hear('answer', (payload) => {
        const decoded = decodeCode(payload, 'answer');
        return decoded !== null && sameBytes(decoded.tag, tag);
      });
      await Promise.race([playCode(offer, 'offer', band, ear, signal, (progress) => onStage({ kind: 'playing', attempt, progress })), ear.failure]);
      onStage({ kind: 'listening' });
      const heard = await Promise.race([reply, ear.failure, wait(REPLY_SECONDS, signal)]);
      if (!heard) continue;
      const { endpoint } = decodeCode(heard.payload, 'answer')!;
      onStage({ kind: 'connecting' });
      await peer.connect(endpoint, 'sender', CONNECT_SECONDS, signal);
      return await finish(peer, endpoint, 'sender', signal);
    }
    throw new TransferError('No reply was heard. Check that the other device is on Files, set to Receives files, and listening. Move them closer, turn both volumes up, or use the audible sound.');
  } catch (error) {
    peer?.close();
    throw error;
  } finally {
    over.abort();
    ear.close();
  }
}

/** Waits for a code and replies. Every repeat of a code gets a fresh reply, because the sender repeats until it hears one. */
export async function pairAsReceiver({ signal: cancel, onStage }: Options): Promise<Link> {
  // Ends with the pairing as well, so no sound or timer outlives it.
  const over = new AbortController();
  const signal = AbortSignal.any([cancel, over.signal]);
  const ear = new Ear(onStage);
  let peer: Peer | null = null;
  const nextOffer = () => ear.hear('offer', (payload) => decodeCode(payload, 'offer') !== null);
  const cancelled = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(aborted()), { once: true }));
  cancelled.catch(() => {});
  try {
    await ear.open();
    if (signal.aborted) throw aborted();
    onStage({ kind: 'listening' });
    let heard = await Promise.race([nextOffer(), ear.failure, cancelled]);
    for (;;) {
      const { payload, band } = heard;
      const { endpoint } = decodeCode(payload, 'offer')!;
      peer = new Peer();
      await peer.describe();
      const code = encodeCode(peer.local, await codeTag(payload));
      await wait(REPLY_DELAY_SECONDS, signal);
      await Promise.race([playCode(code, 'answer', band, ear, signal, (progress) => onStage({ kind: 'playing', attempt: 1, progress })), ear.failure]);
      onStage({ kind: 'connecting' });
      const again = nextOffer();
      const connecting = peer.connect(endpoint, 'receiver', RETRY_SECONDS, signal).then(() => null);
      connecting.catch(() => {});
      const repeat = await Promise.race([connecting, again, ear.failure]);
      if (!repeat) return await finish(peer, endpoint, 'receiver', signal);
      peer.close();
      heard = repeat;
    }
  } catch (error) {
    peer?.close();
    throw error;
  } finally {
    over.abort();
    ear.close();
  }
}
