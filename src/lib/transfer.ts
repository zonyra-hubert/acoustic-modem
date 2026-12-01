/** What the two devices say to each other once they are connected. Knows nothing about WebRTC or the DOM. */
import { sameBytes, sha256 } from './pairing.ts';

export const CHUNK_BYTES = 64 * 1024;
const READ_BYTES = 1024 * 1024;
const ACK_BYTES = 1024 * 1024;
/** Sent but not yet written to the receiver's storage. Bounds the receiver's memory when its disk is slower than the network. */
export const WINDOW_BYTES = 32 * 1024 * 1024;
const MAX_FILES = 500;
const NONCE_BYTES = 16;

export interface FileInfo {
  name: string;
  size: number;
}

/** A source of bytes. A browser File is one. */
export interface Source extends FileInfo {
  slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> };
}

export interface Wire {
  send(data: string | ArrayBuffer): void;
  /** Resolves once little enough is queued that more may be sent. */
  ready(): Promise<void>;
}

export interface Writer {
  write(data: ArrayBuffer): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

export interface Sink {
  open(index: number): Promise<Writer>;
}

/** An error whose message is meant for the person at the screen. */
export class TransferError extends Error {}

/** Messages in arrival order. Once failed, every pending and later read rejects. */
export class Inbox {
  readonly failure: Promise<never>;
  private readonly queue: (string | ArrayBuffer)[] = [];
  private waiting: { resolve: (m: string | ArrayBuffer) => void; reject: (e: Error) => void } | null = null;
  private error: Error | null = null;
  private rejectFailure!: (e: Error) => void;

  constructor() {
    this.failure = new Promise((_, reject) => (this.rejectFailure = reject));
    this.failure.catch(() => {});
  }

  push(message: string | ArrayBuffer): void {
    if (this.error) return;
    if (this.waiting) {
      this.waiting.resolve(message);
      this.waiting = null;
    } else this.queue.push(message);
  }

  fail(error: Error): void {
    if (this.error) return;
    this.error = error;
    this.waiting?.reject(error);
    this.waiting = null;
    this.rejectFailure(error);
  }

  /** What arrived before a failure is still delivered. */
  next(): Promise<string | ArrayBuffer> {
    const message = this.queue.shift();
    if (message !== undefined) return Promise.resolve(message);
    if (this.error) return Promise.reject(this.error);
    return new Promise((resolve, reject) => (this.waiting = { resolve, reject }));
  }
}

type Control = Record<string, unknown> & { t: string };

const BROKEN = 'The other device sent something unexpected, so the transfer was stopped.';

function parse(message: string | ArrayBuffer): Control {
  if (typeof message !== 'string') throw new TransferError(BROKEN);
  let value: unknown;
  try {
    value = JSON.parse(message);
  } catch {
    throw new TransferError(BROKEN);
  }
  if (typeof value !== 'object' || value === null || typeof (value as Control).t !== 'string') throw new TransferError(BROKEN);
  const control = value as Control;
  if (control.t === 'stop') throw new TransferError('The other device stopped the transfer.');
  return control;
}

async function expect(inbox: Inbox, type: string): Promise<Control> {
  const control = parse(await inbox.next());
  if (control.t !== type) throw new TransferError(BROKEN);
  return control;
}

const say = (wire: Wire, control: Control) => wire.send(JSON.stringify(control));

const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

function fromHex(value: unknown, length: number): Uint8Array {
  if (typeof value !== 'string' || !new RegExp(`^[0-9a-f]{${length * 2}}$`).test(value)) throw new TransferError(BROKEN);
  return Uint8Array.from(value.match(/../g)!, (h) => parseInt(h, 16));
}

/**
 * The six digits both screens show. The sender commits to its random number before seeing the receiver's, so a device
 * in the middle gets one guess in a million and cannot try certificates until the digits agree.
 */
export async function shortCode(
  role: 'sender' | 'receiver', wire: Wire, inbox: Inbox, local: Uint8Array, remote: Uint8Array,
): Promise<string> {
  const mine = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  let theirs: Uint8Array;
  if (role === 'sender') {
    say(wire, { t: 'commit', hash: toHex(await sha256(mine)) });
    theirs = fromHex((await expect(inbox, 'nonce')).value, NONCE_BYTES);
    say(wire, { t: 'reveal', value: toHex(mine) });
  } else {
    const hash = fromHex((await expect(inbox, 'commit')).hash, 32);
    say(wire, { t: 'nonce', value: toHex(mine) });
    theirs = fromHex((await expect(inbox, 'reveal')).value, NONCE_BYTES);
    if (!sameBytes(await sha256(theirs), hash)) throw new TransferError(BROKEN);
  }
  const ordered = role === 'sender' ? [local, remote, mine, theirs] : [remote, local, theirs, mine];
  const digest = await sha256(...ordered);
  const number = new DataView(digest.buffer).getUint32(0) % 1_000_000;
  return String(number).padStart(6, '0');
}

/** Resolves when the receiver has stored every file. Progress counts bytes the receiver has written. */
export async function sendFiles(wire: Wire, inbox: Inbox, files: readonly Source[], onProgress: (bytes: number) => void, onAccepted: () => void): Promise<void> {
  say(wire, { t: 'files', files: files.map(({ name, size }) => ({ name, size })) });
  const reply = parse(await inbox.next());
  if (reply.t === 'decline') throw new TransferError('The other device declined the files.');
  if (reply.t !== 'accept') throw new TransferError(BROKEN);
  onAccepted();

  let sent = 0;
  let acked = 0;
  let saved = 0;
  let wake = () => {};
  const listen = async () => {
    while (saved < files.length) {
      const control = parse(await inbox.next());
      if (control.t === 'ack' && typeof control.bytes === 'number' && control.bytes <= sent) {
        acked = control.bytes;
        onProgress(acked);
        wake();
      } else if (control.t === 'saved') saved++;
      else throw new TransferError(BROKEN);
    }
  };
  const listening = listen();
  listening.catch(() => {});
  const stopped = listening.then(() => new Promise<never>(() => {}));
  stopped.catch(() => {});

  for (const file of files) {
    for (let offset = 0; offset < file.size; offset += READ_BYTES) {
      while (sent - acked >= WINDOW_BYTES) await Promise.race([new Promise<void>((resolve) => (wake = resolve)), stopped]);
      const end = Math.min(file.size, offset + READ_BYTES);
      const block = await file.slice(offset, end).arrayBuffer().catch(() => null);
      if (block?.byteLength !== end - offset) throw new TransferError(`“${file.name}” changed or became unreadable while it was being sent.`);
      for (let i = 0; i < block.byteLength; i += CHUNK_BYTES) {
        await Promise.race([wire.ready(), stopped]);
        const chunk = block.slice(i, i + CHUNK_BYTES);
        sent += chunk.byteLength;
        wire.send(chunk);
      }
    }
  }
  await listening;
}

/** Never trust a name from another device: no folders, control characters, hidden files or reserved names. */
export function safeName(name: string): string {
  const cleaned = name
    .normalize('NFC')
    // Control characters, and the direction marks that make "exe.pdf" read as "pdf.exe".
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .replace(/[/\\:*?"<>|]/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '');
  const dot = cleaned.lastIndexOf('.');
  const extension = dot > 0 && cleaned.length - dot <= 16 ? cleaned.slice(dot) : '';
  let stem = [...cleaned.slice(0, cleaned.length - extension.length)].slice(0, 80).join('');
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(stem)) stem = `_${stem}`;
  return (stem || 'file') + extension;
}

/** Keeps names apart: photo.jpg, photo (2).jpg. */
export function uniqueName(name: string, taken: ReadonlySet<string>): string {
  const dot = name.lastIndexOf('.');
  const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  let candidate = name;
  for (let n = 2; taken.has(candidate.toLowerCase()); n++) candidate = `${stem} (${n})${extension}`;
  return candidate;
}

function readFiles(value: unknown): FileInfo[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_FILES) throw new TransferError(BROKEN);
  const taken = new Set<string>();
  return value.map((file: unknown) => {
    const { name, size } = (file ?? {}) as Partial<FileInfo>;
    if (typeof name !== 'string' || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) throw new TransferError(BROKEN);
    const unique = uniqueName(safeName(name), taken);
    taken.add(unique.toLowerCase());
    return { name: unique, size };
  });
}

/** `decide` shows the files to the person and returns where to store them, or null to decline. */
export async function receiveFiles(
  wire: Wire, inbox: Inbox, decide: (files: FileInfo[]) => Promise<Sink | null>, onProgress: (bytes: number) => void,
): Promise<FileInfo[] | null> {
  const files = readFiles((await expect(inbox, 'files')).files);
  const sink = await Promise.race([decide(files), inbox.failure]);
  if (!sink) {
    say(wire, { t: 'decline' });
    return null;
  }
  say(wire, { t: 'accept' });
  let total = 0;
  let acked = 0;
  for (const [index, file] of files.entries()) {
    const writer = await sink.open(index);
    try {
      let received = 0;
      while (received < file.size) {
        const message = await inbox.next();
        if (typeof message === 'string') parse(message);
        if (typeof message === 'string' || message.byteLength === 0 || received + message.byteLength > file.size) throw new TransferError(BROKEN);
        await writer.write(message);
        received += message.byteLength;
        total += message.byteLength;
        onProgress(total);
        if (total - acked >= ACK_BYTES) {
          acked = total;
          say(wire, { t: 'ack', bytes: total });
        }
      }
      await writer.close();
    } catch (error) {
      await writer.abort().catch(() => {});
      throw error;
    }
    acked = total;
    say(wire, { t: 'ack', bytes: total });
    say(wire, { t: 'saved', index });
  }
  return files;
}

export function sayStop(wire: Wire): void {
  try {
    say(wire, { t: 'stop' });
  } catch {
    // Already disconnected.
  }
}
