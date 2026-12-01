import { type ReactNode, useEffect, useRef, useState } from 'react';
import type { BandId } from '../dsp/constants.ts';
import { type Link, pairAsReceiver, pairAsSender, type Stage } from '../lib/link.ts';
import { chooseStorage, formatBytes, type Saved, type Storage } from '../lib/sinks.ts';
import { type FileInfo, receiveFiles, sayStop, sendFiles, TransferError } from '../lib/transfer.ts';
import { useWakeLock } from '../lib/wake-lock.ts';
import { Choice } from './Choice.tsx';
import { SonarButton } from './SonarButton.tsx';

type Role = 'send' | 'receive';

type View =
  | { step: 'idle'; note?: string }
  | { step: 'pairing'; stage: Stage }
  /** The digits are on screen. The receiver sees the files once the sender has confirmed. */
  | { step: 'confirm'; code: string; files: FileInfo[] | null; problem?: string }
  /** The sender has confirmed and the receiver has not answered yet. */
  | { step: 'waiting'; code: string }
  | { step: 'moving'; bytes: number; total: number; rate: number | null }
  | { step: 'done'; files: Saved[]; seconds: number }
  | { step: 'failed'; message: string };

const BAND_OPTIONS = [['ultrasonic', 'Near-ultrasonic (silent)'], ['audible', 'Audible (long range)']] as const;

const count = (n: number) => (n === 1 ? '1 file' : `${n} files`);
const totalSize = (files: readonly FileInfo[]) => files.reduce((n, f) => n + f.size, 0);
const describe = (files: readonly FileInfo[]) => `${count(files.length)}, ${formatBytes(totalSize(files))}`;

function duration(seconds: number): string {
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function stageText(role: Role, stage: Stage): string {
  switch (stage.kind) {
    case 'playing':
      if (role === 'receive') return 'Code received. Playing the reply.';
      return stage.attempt === 1 ? 'Playing the connection code. Keep the devices close.' : `No reply yet. Playing the code again (${stage.attempt} of 3).`;
    case 'listening':
      return role === 'send' ? 'Listening for the reply.' : 'Listening. Now press Connect on the sending device.';
    case 'hearing':
      return role === 'send' ? 'Hearing the reply.' : 'Hearing the connection code.';
    case 'damaged':
      return 'That code arrived damaged. Waiting for it to repeat.';
    case 'connecting':
      return 'Connecting over the local network.';
  }
}

/** Progress, with the speed measured over the last few seconds. */
function createMeter(total: number, show: (view: View) => void) {
  const samples: [time: number, bytes: number][] = [[performance.now(), 0]];
  return (bytes: number) => {
    const now = performance.now();
    if (bytes < total && now - samples.at(-1)![0] < 150) return;
    samples.push([now, bytes]);
    while (samples.length > 2 && now - samples[0]![0] > 4000) samples.shift();
    const [time, start] = samples[0]!;
    show({ step: 'moving', bytes, total, rate: now > time ? ((bytes - start) * 1000) / (now - time) : null });
  };
}

const STEPS: Record<Role, readonly (readonly [steps: readonly View['step'][], title: string, text: string])[]> = {
  send: [
    [['idle', 'failed'], 'Choose files', 'Open this tab on the other device too, choose Receives files and start listening there first.'],
    [['pairing'], 'Connect by sound', 'The devices play each other a code, about 20 seconds each way.'],
    [['confirm', 'waiting'], 'Compare the number', 'Six digits on both screens prove that you reached the right device.'],
    [['moving', 'done'], 'Send', 'Files go straight across the local network, encrypted, with no internet and no server.'],
  ],
  receive: [
    [['idle', 'failed'], 'Start listening', 'Join the same Wi-Fi or hotspot as the sender. It does not need internet.'],
    [['pairing'], 'Connect by sound', 'This device hears the sender’s code and plays one back, about 20 seconds each way.'],
    [['confirm', 'waiting'], 'Compare the number', 'Six digits on both screens prove that you reached the right device.'],
    [['moving', 'done'], 'Receive', 'You choose where the files go before anything is stored.'],
  ],
};

export function FilesPanel() {
  const [role, setRole] = useState<Role>('send');
  const [band, setBand] = useState<BandId>('ultrasonic');
  const [files, setFiles] = useState<File[]>([]);
  const [view, setView] = useState<View>({ step: 'idle' });
  const [picking, setPicking] = useState(false);
  const session = useRef<{ abort: AbortController; link: Link | null } | null>(null);
  const storage = useRef<Storage | null>(null);
  /** What the person decided at the confirm step. */
  const decide = useRef<((value: Storage | boolean | null) => void) | null>(null);

  const busy = !['idle', 'done', 'failed'].includes(view.step);
  useWakeLock(busy);

  useEffect(() => {
    if (!busy) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [busy]);

  useEffect(() => () => {
    session.current?.abort.abort();
    session.current?.link?.close();
  }, []);

  const decision = <T extends Storage | boolean | null>(signal: AbortSignal) =>
    new Promise<T>((resolve, reject) => {
      decide.current = resolve as (value: Storage | boolean | null) => void;
      signal.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')), { once: true });
    });

  const run = async (work: (signal: AbortSignal, adopt: (link: Link) => void) => Promise<void>) => {
    const abort = new AbortController();
    const current: { abort: AbortController; link: Link | null } = { abort, link: null };
    session.current = current;
    try {
      await work(abort.signal, (link) => (current.link = link));
    } catch (error) {
      if (current.link) sayStop(current.link.wire);
      if (abort.signal.aborted) setView({ step: 'idle' });
      else if (error instanceof TransferError) setView({ step: 'failed', message: error.message });
      else if (error instanceof DOMException && error.name === 'QuotaExceededError') setView({ step: 'failed', message: 'This device ran out of storage space.' });
      else setView({ step: 'failed', message: `The transfer failed: ${error instanceof Error ? error.message : String(error)}` });
      await storage.current?.discard();
      storage.current = null;
      // Leave time for the stop message to go out.
      const { link } = current;
      if (link) setTimeout(link.close, 500);
    } finally {
      decide.current = null;
      if (session.current === current) session.current = null;
    }
  };

  const showStage = (signal: AbortSignal) => (stage: Stage) => {
    if (!signal.aborted) setView({ step: 'pairing', stage });
  };

  const startSending = () => run(async (signal, adopt) => {
    setView({ step: 'pairing', stage: { kind: 'playing', attempt: 1, progress: 0 } });
    const link = await pairAsSender(band, { signal, onStage: showStage(signal) });
    adopt(link);
    setView({ step: 'confirm', code: link.code, files });
    await Promise.race([decision<true>(signal), link.inbox.failure]);
    setView({ step: 'waiting', code: link.code });
    const total = totalSize(files);
    let started = 0;
    await Promise.race([
      sendFiles(link.wire, link.inbox, files, createMeter(total, (next) => !signal.aborted && setView(next)), () => {
        started = performance.now();
        setView({ step: 'moving', bytes: 0, total, rate: null });
      }),
      decision<never>(signal),
    ]);
    setView({ step: 'done', files: files.map(({ name, size }) => ({ name, size })), seconds: (performance.now() - started) / 1000 });
    link.close();
  });

  const startReceiving = () => run(async (signal, adopt) => {
    await storage.current?.discard();
    storage.current = null;
    setView({ step: 'pairing', stage: { kind: 'listening' } });
    const link = await pairAsReceiver({ signal, onStage: showStage(signal) });
    adopt(link);
    setView({ step: 'confirm', code: link.code, files: null });
    let started = 0;
    let meter: (bytes: number) => void = () => {};
    const received = await Promise.race([
      receiveFiles(link.wire, link.inbox, async (offered) => {
        setView({ step: 'confirm', code: link.code, files: offered });
        const chosen = await decision<Storage | null>(signal);
        if (chosen) {
          storage.current = chosen;
          started = performance.now();
          const total = totalSize(offered);
          meter = createMeter(total, (next) => !signal.aborted && setView(next));
          setView({ step: 'moving', bytes: 0, total, rate: null });
        }
        return chosen;
      }, (bytes) => meter(bytes)),
      new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')), { once: true })),
    ]);
    if (!received) {
      setTimeout(link.close, 500);
      setView({ step: 'idle', note: 'You declined the files. Nothing was stored.' });
      return;
    }
    const seconds = (performance.now() - started) / 1000;
    setView({ step: 'done', files: await storage.current!.finish(), seconds });
    // The sender closes the connection once it has read the last confirmation. This is for when it cannot.
    setTimeout(link.close, 5000);
  });

  const cancel = () => {
    const { current } = session;
    if (!current) return;
    if (current.link) sayStop(current.link.wire);
    current.abort.abort();
  };

  const accept = async (offered: FileInfo[]) => {
    setPicking(true);
    try {
      // The picker has to open straight from the click.
      const chosen = await chooseStorage(offered);
      if (!chosen) return;
      if (decide.current) decide.current(chosen);
      else await chosen.discard();
    } catch (error) {
      const problem = error instanceof Error ? error.message : String(error);
      setView((v) => (v.step === 'confirm' ? { ...v, problem } : v));
    } finally {
      setPicking(false);
    }
  };

  let stage: ReactNode;
  let status: string;
  switch (view.step) {
    case 'idle':
      status = view.note ?? (role === 'receive' ? 'Start listening here before the other device plays its code.'
        : files.length === 0 ? 'Any size. Sound connects the devices, and the local network carries the files.' : `${describe(files)} ready to send.`);
      break;
    case 'pairing':
      status = stageText(role, view.stage);
      break;
    case 'confirm':
      status = role === 'send' ? 'Connected. Compare the number with the other screen.'
        : view.files ? `The other device wants to send ${describe(view.files)}.` : 'Connected. Waiting for the sender to confirm the number.';
      stage = (
        <>
          <h2>Is this number on the other screen?</h2>
          <p className="match" aria-label={[...view.code].join(' ')}>{view.code.slice(0, 3)} {view.code.slice(3)}</p>
          <p className="quiet">If the numbers differ, another device is answering in place of yours. Cancel and try again somewhere quieter.</p>
          {role === 'receive' && view.files && <FileList files={view.files} />}
          {view.problem && <p role="alert" data-tone="error">{view.problem}</p>}
          <div className="row">
            {role === 'send' && <button type="button" className="button primary" onClick={() => decide.current?.(true)}>Numbers match, send</button>}
            {role === 'receive' && view.files && (
              <>
                <button type="button" className="button primary" disabled={picking} onClick={() => void accept(view.files!)}>Numbers match, receive</button>
                <button type="button" className="button" onClick={() => decide.current?.(null)}>Decline</button>
              </>
            )}
            <button type="button" className="button" onClick={cancel}>Cancel</button>
          </div>
        </>
      );
      break;
    case 'waiting':
      status = 'Waiting for the other device to accept.';
      stage = (
        <>
          <h2>Waiting for the other device</h2>
          <p className="match">{view.code.slice(0, 3)} {view.code.slice(3)}</p>
          <p className="quiet">It shows the same number and {describe(files)}.</p>
          <div className="row"><button type="button" className="button" onClick={cancel}>Cancel</button></div>
        </>
      );
      break;
    case 'moving': {
      const left = view.rate ? (view.total - view.bytes) / view.rate : null;
      status = role === 'send' ? 'Sending. Keep both pages open.' : 'Receiving. Keep both pages open.';
      stage = (
        <>
          <h2>{role === 'send' ? 'Sending' : 'Receiving'}</h2>
          <div className="meter">
            <p className="match">{view.total === 0 ? 100 : Math.floor((view.bytes / view.total) * 100)}%</p>
            <progress max={view.total || 1} value={view.total ? view.bytes : 1} aria-label="Transferred" />
            <p className="quiet">
              {formatBytes(view.bytes)} of {formatBytes(view.total)}
              {view.rate ? `, ${formatBytes(view.rate)} per second` : ''}
              {left !== null && view.bytes < view.total ? `, ${duration(left)} left` : ''}
            </p>
          </div>
          <div className="row"><button type="button" className="button" onClick={cancel}>Cancel</button></div>
        </>
      );
      break;
    }
    case 'done':
      status = role === 'send' ? `The other device has stored ${describe(view.files)}, in ${duration(view.seconds)}.`
        : view.files.some((f) => f.url) ? `Received ${describe(view.files)}. Save what you want to keep: it is removed when this page closes.`
          : `Saved ${describe(view.files)}, in ${duration(view.seconds)}.`;
      stage = (
        <>
          <h2>{role === 'send' ? 'Sent' : 'Received'}</h2>
          <FileList files={view.files} />
        </>
      );
      break;
    case 'failed':
      status = view.message;
      break;
  }

  const reset = (next: Role) => {
    setRole(next);
    if (!(next === 'receive' && view.step === 'done')) setView({ step: 'idle' });
  };
  const progress = view.step !== 'pairing' ? null : view.stage.kind === 'playing' || view.stage.kind === 'hearing' ? view.stage.progress : null;

  return (
    <>
      <header className="title">
        <h1>{role === 'send' ? 'Send files' : 'Receive files'}</h1>
        <p role="status" data-tone={view.step === 'failed' ? 'error' : undefined}>{status}</p>
      </header>
      <div className="columns">
        <section className="panel controls" aria-label="File transfer">
          <Choice legend="This device" value={role} options={[['send', 'Sends files'], ['receive', 'Receives files']]} onChange={reset} disabled={busy} />
          {role === 'send' && (
            <>
              <div className="field">
                <input className="file-input" id="files" type="file" multiple disabled={busy}
                  onChange={(e) => {
                    setFiles([...(e.target.files ?? [])].slice(0, 500));
                    setView({ step: 'idle' });
                  }} />
                <label className="button pick" htmlFor="files">{files.length ? `Change files (${describe(files)})` : 'Choose files'}</label>
              </div>
              <Choice legend="Code sound" value={band} options={BAND_OPTIONS} onChange={setBand} disabled={busy} />
            </>
          )}
          <SonarButton
            label={view.step === 'pairing' ? 'Cancel' : busy ? 'Connected' : role === 'send' ? 'Connect' : 'Listen'}
            hint={view.step === 'pairing' ? (progress !== null ? `${Math.round(progress * 100)}%` : 'Uses the microphone')
              : busy ? 'Over the local network' : role === 'send' && files.length === 0 ? 'Choose files first' : 'Uses the microphone'}
            active={view.step === 'pairing'}
            progress={progress}
            disabled={view.step === 'pairing' ? false : busy || (role === 'send' && files.length === 0)}
            onClick={() => (view.step === 'pairing' ? cancel() : void (role === 'send' ? startSending() : startReceiving()))}
          />
        </section>
        <section className="panel stage" aria-label="Progress" aria-live="polite">
          {stage ?? (
            <>
              <h2>How it works</h2>
              <ol className="steps">
                {STEPS[role].map(([steps, title, text]) => (
                  <li key={title} data-now={steps.includes(view.step) || undefined}>
                    <span>{title}</span>
                    <span>{text}</span>
                  </li>
                ))}
              </ol>
            </>
          )}
        </section>
      </div>
    </>
  );
}

function FileList({ files }: { files: readonly Saved[] }) {
  return (
    <ul className="files">
      {files.map((f) => (
        <li key={f.name}>
          <span className="name">{f.name}</span>
          <span className="num">{formatBytes(f.size)}</span>
          {f.url && <a className="button" href={f.url} download={f.name}>Save</a>}
        </li>
      ))}
    </ul>
  );
}
