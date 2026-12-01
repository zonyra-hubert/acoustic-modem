import { describe, expect, it } from 'vitest';
import { CHUNK_BYTES, type FileInfo, Inbox, receiveFiles, safeName, sendFiles, shortCode, type Sink, type Source, TransferError, uniqueName, WINDOW_BYTES, type Wire } from '../src/lib/transfer.ts';

function pair() {
  const a = new Inbox();
  const b = new Inbox();
  const log: (string | ArrayBuffer)[] = [];
  const wire = (to: Inbox): Wire => ({
    send: (data) => {
      log.push(data);
      setTimeout(() => to.push(data), 0);
    },
    ready: () => new Promise((r) => setTimeout(r, 0)),
  });
  return { sender: { wire: wire(b), inbox: a }, receiver: { wire: wire(a), inbox: b }, log };
}

const bytesOf = (size: number) => Uint8Array.from({ length: size }, (_, i) => (i * 31 + (i >> 8)) & 255);
const source = (name: string, data: Uint8Array): Source => ({
  name, size: data.length,
  slice: (from, to) => ({ arrayBuffer: async () => data.slice(from, to).buffer as ArrayBuffer }),
});
function memory() {
  const stored: Uint8Array[][] = [];
  const closed: boolean[] = [];
  const aborted: boolean[] = [];
  const sink: Sink = {
    open: async (i) => {
      stored[i] = [];
      return {
        write: async (data) => void stored[i]!.push(new Uint8Array(data)),
        close: async () => void (closed[i] = true),
        abort: async () => void (aborted[i] = true),
      };
    },
  };
  return { sink, stored, closed, aborted, file: (i: number) => new Uint8Array(Buffer.concat(stored[i]!)) };
}
const nothing = () => {};

describe('transfer', () => {
  it('delivers several files byte for byte, empty and odd sizes included', async () => {
    const { sender, receiver } = pair();
    const contents = [0, 1, CHUNK_BYTES, CHUNK_BYTES + 1, 3_000_017].map(bytesOf);
    const out = memory();
    let offered: FileInfo[] = [];
    let sentProgress = 0;
    const receiving = receiveFiles(receiver.wire, receiver.inbox, async (files) => {
      offered = files;
      return out.sink;
    }, nothing);
    await sendFiles(sender.wire, sender.inbox, contents.map((c, i) => source(`f${i}.bin`, c)), (n) => (sentProgress = n), nothing);
    expect((await receiving)!.length).toBe(5);
    expect(offered.map((f) => f.size)).toEqual(contents.map((c) => c.length));
    contents.forEach((content, i) => expect(Buffer.compare(out.file(i), content)).toBe(0));
    expect(out.closed).toEqual([true, true, true, true, true]);
    expect(sentProgress).toBe(contents.reduce((n, c) => n + c.length, 0));
  });

  it('sends no more than the window ahead of what the receiver has stored', async () => {
    const { sender, receiver } = pair();
    const size = WINDOW_BYTES * 2;
    let sent = 0;
    let written = 0;
    let ahead = 0;
    const wire: Wire = { ...sender.wire, send: (data) => {
      if (typeof data !== 'string') ahead = Math.max(ahead, (sent += data.byteLength) - written);
      sender.wire.send(data);
    } };
    const slow: Sink = { open: async () => ({
      write: async (d) => {
        if ((written += d.byteLength) % (CHUNK_BYTES * 8) === 0) await new Promise((r) => setTimeout(r, 1));
      },
      close: async () => {}, abort: async () => {},
    }) };
    const big: Source = { name: 'big', size, slice: (a, b) => ({ arrayBuffer: async () => new ArrayBuffer(b - a) }) };
    const receiving = receiveFiles(receiver.wire, receiver.inbox, async () => slow, nothing);
    await sendFiles({ ...wire, ready: async () => {} }, sender.inbox, [big], nothing, nothing);
    await receiving;
    expect(written).toBe(size);
    expect(ahead).toBeLessThanOrEqual(WINDOW_BYTES + 2 * 1024 * 1024);
  });

  it('tells the sender when the files are declined', async () => {
    const { sender, receiver, log } = pair();
    const receiving = receiveFiles(receiver.wire, receiver.inbox, async () => null, nothing);
    await expect(sendFiles(sender.wire, sender.inbox, [source('a', bytesOf(10))], nothing, nothing)).rejects.toThrow('declined');
    expect(await receiving).toBeNull();
    expect(log.some((m) => typeof m !== 'string')).toBe(false);
  });

  it('stops both sides and discards the partial file when the connection breaks', async () => {
    const { sender, receiver } = pair();
    const out = memory();
    const receiving = receiveFiles(receiver.wire, receiver.inbox, async () => out.sink, (n) => {
      if (n > 5 * CHUNK_BYTES) for (const side of [sender, receiver]) side.inbox.fail(new TransferError('gone'));
    });
    const sending = sendFiles(sender.wire, sender.inbox, [source('a', bytesOf(20_000_000))], nothing, nothing);
    await Promise.all([expect(receiving).rejects.toThrow('gone'), expect(sending).rejects.toThrow('gone')]);
    expect(out.aborted).toEqual([true]);
    expect(out.closed).toEqual([]);
  });

  it('notices a file that shrinks while it is being sent', async () => {
    const { sender, receiver } = pair();
    const shrunk: Source = { name: 'log.txt', size: 5_000_000, slice: () => ({ arrayBuffer: async () => new ArrayBuffer(7) }) };
    receiveFiles(receiver.wire, receiver.inbox, async () => memory().sink, nothing).catch(nothing);
    await expect(sendFiles(sender.wire, sender.inbox, [shrunk], nothing, nothing)).rejects.toThrow('log.txt');
  });

  it('refuses more data than was announced, and malformed file lists', async () => {
    const { receiver } = pair();
    const out = memory();
    receiver.inbox.push(JSON.stringify({ t: 'files', files: [{ name: 'a', size: 5 }] }));
    receiver.inbox.push(new ArrayBuffer(6));
    await expect(receiveFiles(receiver.wire, receiver.inbox, async () => out.sink, nothing)).rejects.toThrow(TransferError);
    expect(out.aborted).toEqual([true]);
    for (const files of [null, [], [{ name: 'a' }], [{ name: 1, size: 1 }], [{ name: 'a', size: -1 }], [{ name: 'a', size: 1.5 }], [{ name: 'a', size: 1e300 }], [null], Array(501).fill({ name: 'a', size: 1 })]) {
      const inbox = new Inbox();
      inbox.push(JSON.stringify({ t: 'files', files }));
      await expect(receiveFiles(receiver.wire, inbox, async () => out.sink, nothing)).rejects.toThrow(TransferError);
    }
    for (const junk of ['not json', '3', 'null', '{}', new ArrayBuffer(3)]) {
      const inbox = new Inbox();
      inbox.push(junk);
      await expect(receiveFiles(receiver.wire, inbox, async () => out.sink, nothing)).rejects.toThrow(TransferError);
    }
  });
});

describe('short code', () => {
  const A = bytesOf(32);
  const B = bytesOf(32).reverse();
  it('is the same six digits on both sides, and different every time', async () => {
    const codes = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const { sender, receiver } = pair();
      const [a, b] = await Promise.all([shortCode('sender', sender.wire, sender.inbox, A, B), shortCode('receiver', receiver.wire, receiver.inbox, B, A)]);
      expect(a).toBe(b);
      expect(a).toMatch(/^\d{6}$/);
      codes.add(a);
    }
    expect(codes.size).toBeGreaterThan(17);
  });
  it('differs when the certificates differ, as with a device in the middle', async () => {
    let equal = 0;
    for (let i = 0; i < 10; i++) {
      const { sender, receiver } = pair();
      const [a, b] = await Promise.all([shortCode('sender', sender.wire, sender.inbox, A, B), shortCode('receiver', receiver.wire, receiver.inbox, A, A)]);
      if (a === b) equal++;
    }
    expect(equal).toBe(0);
  });
  it('refuses a sender that changes its number after seeing ours', async () => {
    const { receiver } = pair();
    receiver.inbox.push(JSON.stringify({ t: 'commit', hash: '00'.repeat(32) }));
    receiver.inbox.push(JSON.stringify({ t: 'reveal', value: '11'.repeat(16) }));
    await expect(shortCode('receiver', receiver.wire, receiver.inbox, B, A)).rejects.toThrow(TransferError);
  });
});

describe('file names', () => {
  it('cannot leave the folder or disguise themselves', () => {
    expect(safeName('../../etc/passwd')).toBe('_.._etc_passwd');
    expect(safeName('C:\\Windows\\a.exe')).toBe('C__Windows_a.exe');
    expect(safeName('.bashrc')).toBe('bashrc');
    expect(safeName('photo\u202Egpj.exe')).toBe('photogpj.exe');
    expect(safeName('a\u0000b\n.txt')).toBe('ab.txt');
    expect(safeName('CON.txt')).toBe('_CON.txt');
    for (const empty of ['', '...', ' ', '\u0000']) expect(safeName(empty)).toBe('file');
    expect(safeName(`${'x'.repeat(400)}.mp4`)).toBe(`${'x'.repeat(80)}.mp4`);
    expect(safeName('ɛdin résumé 👋.pdf')).toBe('ɛdin résumé 👋.pdf');
  });
  it('keeps duplicates apart', () => {
    expect(uniqueName('a.jpg', new Set(['a.jpg', 'a (2).jpg']))).toBe('a (3).jpg');
    expect(uniqueName('README', new Set(['readme']))).toBe('README (2)');
  });
});
