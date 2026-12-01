// The built app in a real headless Chrome. The microphone is a WAV file made by our own modulator, so the
// whole receive path runs: getUserMedia, filters, AudioWorklet, decoder, UI. No sound is played or recorded.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import puppeteer from 'puppeteer-core';
import { preview } from 'vite';
import { BANDS } from '../src/dsp/constants.ts';
import { modulate } from '../src/dsp/modulator.ts';
import { encodePacket } from '../src/dsp/packet.ts';

const ROOT = resolve(import.meta.dirname, '..');
const SHOTS = process.env.SHOTS;
const RATE = 48_000;
let failed = 0;
function check(name, ok, detail = '') {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === '' ? '' : `  (${detail})`}`);
}

function wav(parts) {
  const length = parts.reduce((n, p) => n + p.length, 0);
  const out = Buffer.alloc(44 + length * 2);
  out.write('RIFF', 0);
  out.writeUInt32LE(36 + length * 2, 4);
  out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(RATE, 24);
  out.writeUInt32LE(RATE * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36);
  out.writeUInt32LE(length * 2, 40);
  let at = 44;
  for (const part of parts) for (const v of part) at = out.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), at);
  return out;
}
const silence = (seconds) => new Float32Array(Math.round(seconds * RATE));
const message = (text, mode, band) =>
  modulate(encodePacket(new TextEncoder().encode(text), mode), BANDS[band], RATE).map((v) => v * 0.2 + (Math.random() - 0.5) * 0.02);

const dir = mkdtempSync(join(tmpdir(), 'earshot-'));
const file = join(dir, 'mic.wav');
// Played twice: a busy machine drops captured audio, and a damaged message must be sent again, as a person would.
const script = () => [
  message('WIFI:S:Legon Hall;T:WPA;P:wave;;', 'wifi', 'ultrasonic'), silence(0.8),
  message('https://ug.edu.gh', 'url', 'audible'), silence(0.8),
  message('javascript:alert(1)', 'url', 'ultrasonic'), silence(0.8),
];
writeFileSync(file, wav([silence(2), ...script(), ...script(), silence(2)]));

const server = await preview({ root: ROOT, logLevel: 'error', preview: { port: 0, host: '127.0.0.1' } });
const url = server.resolvedUrls.local[0];
const launch = (...args) => puppeteer.launch({
  executablePath: process.env.CHROME ?? '/usr/bin/google-chrome', headless: true, pipe: true, userDataDir: mkdtempSync(join(dir, 'profile-')),
  args: ['--no-first-run', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${file}%noloop`, ...args],
});
const shot = async (page, name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
};
const click = (page, selector) => page.locator(selector).click();
const textOf = (page, selector) => page.$$eval(selector, (els) => els.map((e) => e.textContent.trim()));
const waitText = (page, text, timeout = 30_000) =>
  page.waitForFunction((t) => document.body.innerText.includes(t), { timeout }, text).then(() => true, () => false);

const problems = [];
let browser;
try {
  browser = await launch('--use-fake-ui-for-media-stream');
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  page.on('pageerror', (e) => problems.push(e.message));
  page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
  const external = [];
  page.on('request', (r) => !r.url().startsWith(url) && !r.url().startsWith('data:') && external.push(r.url()));
  await page.goto(url, { waitUntil: 'networkidle0' });

  // Send
  check('send is disabled with no message', await page.$eval('#panel-send .sonar button', (b) => b.disabled));
  await page.type('#message', 'hi');
  check('airtime is shown', await waitText(page, '2 of 255 bytes, 2.1 s to play.'), (await textOf(page, '#panel-send .title p'))[0]);
  await shot(page, 'send-ready');
  await click(page, '#panel-send .sonar button');
  check('sending shows progress', await waitText(page, 'Stop', 3000));
  await new Promise((r) => setTimeout(r, 1200));
  await shot(page, 'send-playing');
  check('sending finishes', await waitText(page, 'Sent 2 bytes in 2.1 s', 8000));
  await page.$eval('#message', (e) => e.focus());
  await page.keyboard.type('x'.repeat(260), { delay: 0 });
  check('too long is refused with its size', await waitText(page, '262 bytes is too long', 3000));
  check('send is disabled when too long', await page.$eval('#panel-send .sonar button', (b) => b.disabled));
  await page.evaluate(() => [...document.querySelectorAll('#panel-send .choice span')].find((s) => s.textContent === 'Wi-Fi login').click());
  await page.type('#ssid', 'Legon Hall');
  await page.type('#password', 'correct-horse');
  check('wifi form is sendable', await page.$eval('#panel-send .sonar button', (b) => !b.disabled));
  await shot(page, 'send-wifi');

  // Receive, through the fake microphone
  await click(page, '#tab-receive');
  await shot(page, 'receive-idle');
  await click(page, '#panel-receive .sonar button');
  check('sync is found', await waitText(page, 'Receiving.', 15_000));
  await new Promise((r) => setTimeout(r, 2500));
  await shot(page, 'receive-receiving');
  const damaged = page.waitForFunction(() => document.body.innerText.includes('failed its checksum'), { timeout: 70_000 }).then(() => true, () => false);
  check('wifi message is decoded (ultrasonic)', await waitText(page, 'Legon Hall', 45_000), await page.$eval('#panel-receive .title p', (e) => e.textContent));
  check('password starts hidden', !(await page.$eval('.inbox', (e) => e.innerText)).includes('wave'));
  await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent === 'Show password')?.click());
  check('password can be shown', await waitText(page, 'wave', 2000));
  check('link is decoded (audible)', await waitText(page, 'https://ug.edu.gh', 35_000));
  check('script link is decoded as text only', await waitText(page, 'javascript:alert(1)', 35_000));
  const links = await page.$$eval('.actions a', (as) => as.map((a) => a.href));
  check('only the https link can be opened', links.length > 0 && links.every((l) => l === 'https://ug.edu.gh/'), links.join(' '));
  if (await Promise.race([damaged, new Promise((r) => setTimeout(r, 50, false))])) console.log('note  a message arrived damaged and the resend was used (audio dropouts on a busy machine)');
  check('signal is rated', ['Strong', 'Good'].includes((await textOf(page, '#panel-receive .reading .badge'))[0]), (await textOf(page, '#panel-receive .reading')).join());
  await shot(page, 'receive-messages');
  await click(page, '#panel-receive .sonar button');
  check('listening stops', await waitText(page, 'Start listening', 3000));

  // Loopback, internal route
  await click(page, '.bar .button');
  for (const label of ['Near-ultrasonic', 'Audible']) {
    await page.evaluate((l) => {
      const pick = (t) => [...document.querySelectorAll('.loopback .choice span')].find((s) => s.textContent === t).click();
      pick('Internal (no hardware)');
      pick(l);
    }, label);
    const before = (await page.$$('.loopback tbody tr')).length;
    await click(page, '.loopback .primary');
    await page.waitForFunction((n) => document.querySelectorAll('.loopback tbody tr').length > n, { timeout: 30_000 }, before);
    const row = await textOf(page, '.loopback tbody tr:first-child td');
    check(`internal loopback, ${label}`, row[0] === 'Decoded' && row[3].startsWith('0 of ') && row[4] === '0', row.join(' | '));
  }
  await shot(page, 'loopback');
  await click(page, '.bar .button');

  // Phone and tablet
  for (const width of [390, 768]) {
    await page.setViewport({ width, height: 844 });
    for (const tab of ['send', 'receive', 'files']) {
      await click(page, `#tab-${tab}`);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      check(`no sideways scroll: ${tab} at ${width}px`, overflow <= 0, overflow);
      await shot(page, `${tab}-${width}`);
    }
  }

  // Offline
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await server.close();
  await page.reload({ waitUntil: 'load' });
  check('loads with the server gone', await waitText(page, 'Earshot', 5000));
  await page.setViewport({ width: 1440, height: 900 });
  await click(page, '.bar .button');
  await page.evaluate(() => [...document.querySelectorAll('.loopback .choice span')].find((s) => s.textContent === 'Internal (no hardware)').click());
  await click(page, '.loopback .primary');
  check('sends and decodes with the server gone', await waitText(page, 'Decoded', 30_000));
  check('never contacts another server', external.length === 0, external.join(' '));
  check('no page errors', problems.length === 0, problems.join(' / '));
  await browser.close();
} finally {
  await browser?.close().catch(() => {});
  await server.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exit(failed ? 1 : 0);
