// Two copies of the built app in one page, each one's speaker wired to the other's microphone (and, as in a room,
// to its own). The sound, the codes and the WebRTC connection are all real; nothing reaches real audio hardware.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import puppeteer from 'puppeteer-core';
import { preview } from 'vite';

const ROOT = resolve(import.meta.dirname, '..');
const SHOTS = process.env.SHOTS;
let failed = 0;
function check(name, ok, detail = '') {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === '' ? '' : `  (${detail})`}`);
}

const dir = mkdtempSync(join(process.env.E2E_TMP ?? tmpdir(), 'earshot-files-'));
const server = await preview({ root: ROOT, logLevel: 'error', preview: { port: 0, host: '127.0.0.1' } });
const url = server.resolvedUrls.local[0];
const browser = await puppeteer.launch({
  executablePath: process.env.CHROME ?? '/usr/bin/google-chrome', headless: true, pipe: true, userDataDir: join(dir, 'profile'),
  args: ['--no-first-run', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--mute-audio'],
});

const problems = [];
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 1500 });
  // The app warns before leaving mid-transfer.
  page.on('dialog', (d) => d.accept());
  page.on('pageerror', (e) => problems.push(e.message));
  page.on('console', (m) => m.type() === 'error' && !/Failed to load resource|multiple 'beforeunload'/.test(m.text()) && problems.push(m.text()));
  page.on('response', (r) => r.status() >= 400 && problems.push(`${r.status()} ${r.url()}`));
  // Runs in every frame: sound meant for the speaker goes to a bus the other frame can hear.
  await page.evaluateOnNewDocument(() => {
    if (window === window.top) return;
    const real = Object.getOwnPropertyDescriptor(BaseAudioContext.prototype, 'destination');
    const setup = (context) => {
      if (!context.__bus) {
        context.__bus = context.createGain();
        context.__out = context.createMediaStreamDestination();
        context.__bus.connect(context.__out);
        // A silent path to the real destination keeps the graph running.
        const mute = context.createGain();
        mute.gain.value = 0;
        context.__bus.connect(mute).connect(real.get.call(context));
        window.__context = context;
      }
      return context;
    };
    Object.defineProperty(AudioContext.prototype, 'destination', { get() { return setup(this).__bus; } });
    const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    window.__deaf = false;
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      (await getUserMedia(constraints)).getTracks().forEach((t) => t.stop());
      const context = setup(window.__context ?? new AudioContext({ sampleRate: 48000 }));
      const { frames } = window.parent;
      const other = frames[0] === window ? frames[1] : frames[0];
      const microphone = context.createMediaStreamDestination();
      const air = context.createGain();
      air.gain.value = window.__deaf ? 0 : 0.3;
      window.__air = air.gain;
      air.connect(microphone);
      context.__bus.connect(air);
      // The other device may not have made any sound yet.
      const join = () => {
        if (!other.__context?.__out) return setTimeout(join, 100);
        context.createMediaStreamSource(other.__context.__out.stream).connect(air);
      };
      join();
      return microphone.stream;
    };
  });
  await browser.defaultBrowserContext().overridePermissions(url, ['microphone']);

  let sender, receiver;
  const open = async () => {
    await page.goto('about:blank');
    await page.goto(url);
    await page.evaluate((u) => {
      document.body.innerHTML = `<iframe name=s src="${u}" allow="microphone"></iframe><iframe name=r src="${u}" allow="microphone"></iframe>`;
      document.body.style.margin = 0;
      for (const f of document.querySelectorAll('iframe')) f.style.cssText = 'width:100%;height:740px;border:0;display:block';
    }, url);
    sender = await (await page.waitForSelector('iframe[name=s]')).contentFrame();
    receiver = await (await page.waitForSelector('iframe[name=r]')).contentFrame();
    for (const frame of [sender, receiver]) {
      await frame.waitForSelector('#tab-files');
      await frame.evaluate(() => {
        document.querySelector('#tab-files').click();
        // Pickers cannot be operated by a test; without them files go to private storage.
        delete window.showSaveFilePicker;
        delete window.showDirectoryPicker;
        window.showSaveFilePicker = undefined;
        window.showDirectoryPicker = undefined;
      });
    }
    await press(receiver, 'Receives files', 'span');
  };
  const press = (frame, text, selector = 'button') => frame.evaluate((t, s) => {
    const all = [...document.querySelectorAll(`#panel-files ${s}`)];
    const hit = all.find((e) => e.textContent.trim().startsWith(t));
    if (!hit) throw new Error(`no ${t} in ${all.map((e) => e.textContent).join('|')}`);
    hit.click();
  }, text, selector);
  const status = (frame) => frame.$eval('#panel-files .title p', (e) => e.textContent);
  const sees = (frame, text, ms = 90_000) =>
    frame.waitForFunction((t) => document.querySelector('#panel-files').innerText.includes(t), { timeout: ms, polling: 100 }, text).then(() => true, () => false);
  const shot = async (name) => {
    if (!SHOTS) return;
    mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: join(SHOTS, `${name}.png`) });
  };
  const choose = async (paths) => (await sender.$('#files')).uploadFile(...paths);
  const pair = async () => {
    await press(receiver, 'Listen');
    check('receiver listens', await sees(receiver, 'Listening. Now press Connect', 10_000), await status(receiver));
    await press(sender, 'Connect');
    const connected = (await sees(sender, 'Is this number', 170_000)) && (await sees(receiver, 'Is this number', 20_000));
    check('paired by sound, connected by WebRTC', connected, connected ? '' : `${await status(sender)} / ${await status(receiver)}`);
    if (!connected) throw new Error('not paired');
  };
  const number = (frame) => frame.$eval('#panel-files .match', (e) => e.textContent);

  const big = join(dir, 'big video.bin');
  const bigBytes = Buffer.alloc(200 * 1000 * 1000, 0).map((_, i) => (i * 31 + (i >> 11)) & 255);
  writeFileSync(big, bigBytes);
  const small = join(dir, 'ɛdin notes.txt');
  writeFileSync(small, 'hello from the other side\n');
  const empty = join(dir, 'empty.dat');
  writeFileSync(empty, '');

  // A transfer from start to finish
  await open();
  check('cannot connect without files', await sender.$eval('#panel-files .sonar button', (b) => b.disabled));
  await choose([big, small, empty]);
  check('shows what will be sent', await sees(sender, '3 files, 200 MB', 5000), await status(sender));
  await shot('files-ready');
  const t0 = Date.now();
  await pair();
  console.log(`      pairing took ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  const numbers = [await number(sender), await number(receiver)];
  check('both screens show the same number', numbers[0] === numbers[1] && /^\d{3} \d{3}$/.test(numbers[0]), numbers.join(' / '));
  check('receiver sees nothing before the sender confirms', (await receiver.$('#panel-files .files')) === null);
  await press(sender, 'Numbers match, send');
  check('receiver is asked, with names and sizes', (await sees(receiver, 'wants to send 3 files, 200 MB', 5000)) && (await sees(receiver, 'ɛdin notes.txt', 1000)));
  check('sender waits for the receiver', await sees(sender, 'Waiting for the other device to accept', 3000));
  await shot('files-confirm');
  await press(receiver, 'Numbers match, receive');
  await sees(sender, 'per second', 10_000);
  await shot('files-moving');
  check('sender is told the files are stored', await sees(sender, 'The other device has stored 3 files, 200 MB', 120_000), await status(sender));
  check('receiver offers the files', await sees(receiver, 'Received 3 files, 200 MB', 5000), await status(receiver));
  const hashes = await receiver.evaluate(async () => {
    const out = {};
    for (const a of document.querySelectorAll('#panel-files .files a')) {
      const data = await (await fetch(a.href)).arrayBuffer();
      out[a.download] = [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))].map((b) => b.toString(16).padStart(2, '0')).join('');
    }
    return out;
  });
  const hash = (data) => createHash('sha256').update(data).digest('hex');
  check('200 MB arrives byte for byte', hashes['big video.bin'] === hash(bigBytes));
  check('small and empty files arrive byte for byte', hashes['ɛdin notes.txt'] === hash('hello from the other side\n') && hashes['empty.dat'] === hash(''));
  await shot('files-done');

  // Optional: HUGE=2500 sends that many megabytes and watches memory. /tmp may live in memory: set E2E_TMP to a disk
  if (process.env.HUGE) {
    const size = Number(process.env.HUGE) * 1e6;
    const huge = join(process.env.HUGE_DIR ?? dir, 'huge.bin');
    writeFileSync(huge, '');
    truncateSync(huge, size);
    await open();
    await receiver.evaluate(() => {
      window.showSaveFilePicker = async () => (await navigator.storage.getDirectory()).getFileHandle('huge', { create: true });
    });
    await choose([huge]);
    await pair();
    await press(sender, 'Numbers match, send');
    await sees(receiver, 'wants to send', 5000);
    await press(receiver, 'Numbers match, receive');
    let peak = 0;
    let finished = false;
    const watch = (async () => {
      while (!finished) {
        const rss = readdirSync('/proc').filter((p) => /^\d+$/.test(p)).map((p) => {
          try {
            if (!readFileSync(`/proc/${p}/cmdline`, 'utf8').includes(dir)) return 0;
            return Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${p}/status`, 'utf8'))?.[1] ?? 0);
          } catch {
            return 0;
          }
        });
        peak = Math.max(peak, ...rss);
        await new Promise((r) => setTimeout(r, 2000));
      }
    })();
    const ok = await sees(sender, 'The other device has stored 1 file', 900_000);
    finished = true;
    await watch;
    const got = await receiver.evaluate(async () => (await (await (await navigator.storage.getDirectory()).getFileHandle('huge')).getFile()).size);
    check(`${process.env.HUGE} MB arrives complete`, ok && got === size, `${await status(sender)} largest process ${(peak / 1e6).toFixed(2)} GB`);
    await receiver.evaluate(async () => (await navigator.storage.getDirectory()).removeEntry('huge'));
  }

  // Decline
  await open();
  await choose([small]);
  await pair();
  await press(sender, 'Numbers match, send');
  await sees(receiver, 'wants to send 1 file', 5000);
  await press(receiver, 'Decline');
  check('sender is told about a decline', await sees(sender, 'declined the files', 5000), await status(sender));
  check('receiver stored nothing', await sees(receiver, 'Nothing was stored', 3000));

  // Cancel halfway, straight to disk through a save picker
  await open();
  await receiver.evaluate(() => {
    window.showSaveFilePicker = async ({ suggestedName }) => (await navigator.storage.getDirectory()).getFileHandle(`picked ${suggestedName}`, { create: true });
  });
  await choose([big]);
  await pair();
  await press(sender, 'Numbers match, send');
  await sees(receiver, 'wants to send', 5000);
  await press(receiver, 'Numbers match, receive');
  await receiver.waitForFunction(() => Number.parseInt(document.querySelector('#panel-files .match')?.textContent ?? '0', 10) >= 5, { timeout: 20_000, polling: 10 });
  await press(sender, 'Cancel');
  check('receiver is told about a cancel', await sees(receiver, 'The other device', 8000), await status(receiver));
  const left = await receiver.evaluate(async () => (await (await (await navigator.storage.getDirectory()).getFileHandle('picked big video.bin')).getFile()).size);
  check('a cancelled file leaves no partial data', left === 0, left);

  // The first reply is lost: the sender repeats, and the receiver has to answer again with a fresh connection
  await open();
  await choose([small]);
  await press(receiver, 'Listen');
  await press(sender, 'Connect');
  await sees(receiver, 'Playing the reply', 60_000);
  await sender.evaluate(() => (window.__air.value = 0));
  await sees(receiver, 'Connecting', 60_000);
  await sender.evaluate(() => (window.__air.value = 0.3));
  const recovered = (await sees(sender, 'Is this number', 150_000)) && (await sees(receiver, 'Is this number', 10_000));
  check('recovers when a reply is lost', recovered, `${await status(sender)} / ${await status(receiver)}`);

  // Nobody answers
  await open();
  await choose([small]);
  await receiver.evaluate(() => (window.__deaf = true));
  await press(receiver, 'Listen');
  await press(sender, 'Connect');
  check('sender repeats its code when nothing answers', await sees(sender, 'Playing the code again (2 of 3)', 90_000), await status(sender));
  await press(sender, 'Cancel');
  check('pairing can be cancelled', await sees(sender, 'Connect', 3000));

  check('no page errors', problems.length === 0, problems.join(' / '));
} catch (error) {
  check(`ran to the end`, false, `${error.message} ${problems.join(' / ')}`);
} finally {
  await browser.close().catch(() => {});
  await server.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exit(failed ? 1 : 0);
