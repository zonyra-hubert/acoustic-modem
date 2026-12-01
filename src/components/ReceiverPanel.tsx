import { useEffect, useRef, useState } from 'react';
import type { BandId } from '../dsp/constants.ts';
import type { State } from '../dsp/demodulator.ts';
import { HEADER_SYMBOLS, type Mode } from '../dsp/packet.ts';
import { microphoneError, type Receiver, type ReceiverEvent, startReceiver } from '../dsp/receiver.ts';
import { parseWifi, safeUrl } from '../lib/payload.ts';
import { useWakeLock } from '../lib/wake-lock.ts';
import { Choice } from './Choice.tsx';
import { SonarButton } from './SonarButton.tsx';
import { Spectrogram } from './Spectrogram.tsx';
import { SymbolRoll } from './SymbolRoll.tsx';

interface Message {
  id: number;
  text: string;
  mode: Mode;
  corrected: number;
  snr: number;
  at: Date;
}

interface Reception {
  band: BandId;
  symbols: (number | undefined)[];
  received: number;
}

const STATE_TEXT: Record<State, string> = {
  IDLE: 'Listening on both bands for a sync sweep.',
  SYNC_LOCKED: 'Sync found. Reading the header.',
  RECEIVING: 'Receiving.',
  DECODING: 'Checking the message.',
};

function quality(snr: number | null): { label: string; level: 'none' | 'weak' | 'good' | 'strong' } {
  if (snr === null) return { label: 'No signal yet', level: 'none' };
  if (snr < 9) return { label: 'Weak', level: 'weak' };
  return snr < 16 ? { label: 'Good', level: 'good' } : { label: 'Strong', level: 'strong' };
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [state, setState] = useState<'idle' | 'done' | 'failed'>('idle');
  useEffect(() => {
    if (state === 'idle') return;
    const timer = setTimeout(() => setState('idle'), 1600);
    return () => clearTimeout(timer);
  }, [state]);
  const copy = () => navigator.clipboard.writeText(text).then(() => setState('done'), () => setState('failed'));
  return (
    <button type="button" className="button" onClick={() => void copy()}>
      {state === 'done' ? 'Copied' : state === 'failed' ? 'Copy failed' : label}
    </button>
  );
}

function MessageCard({ message }: { message: Message }) {
  const [shown, setShown] = useState(false);
  const wifi = message.mode === 'wifi' ? parseWifi(message.text) : null;
  const url = wifi ? null : safeUrl(message.text);
  return (
    <li className="message">
      <div className="message-body">
        {wifi ? (
          <dl>
            <dt>Network</dt>
            <dd>{wifi.ssid}</dd>
            <dt>Security</dt>
            <dd>{wifi.encryption === 'nopass' ? 'None (open)' : wifi.encryption}</dd>
            {wifi.encryption !== 'nopass' && (
              <>
                <dt>Password</dt>
                <dd>{shown ? wifi.password : '•'.repeat(8)}</dd>
              </>
            )}
          </dl>
        ) : (
          <p className="message-text">{message.text}</p>
        )}
        <p className="quiet">
          {message.at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
          {`, ${message.snr.toFixed(0)} dB signal to noise, ${message.corrected === 1 ? '1 bit' : `${message.corrected} bits`} repaired`}
        </p>
      </div>
      <div className="actions">
        {url && <a className="button" href={url} target="_blank" rel="noopener noreferrer">Open link</a>}
        {wifi && wifi.encryption !== 'nopass' && (
          <>
            <button type="button" className="button" onClick={() => setShown(!shown)}>{shown ? 'Hide password' : 'Show password'}</button>
            <CopyButton text={wifi.password} label="Copy password" />
          </>
        )}
        {!wifi && <CopyButton text={message.text} label="Copy text" />}
      </div>
    </li>
  );
}

export function ReceiverPanel() {
  const [receiver, setReceiver] = useState<Receiver | null>(null);
  const [starting, setStarting] = useState(false);
  const [state, setState] = useState<State>('IDLE');
  const [view, setView] = useState<BandId>('ultrasonic');
  const [snr, setSnr] = useState<number | null>(null);
  const [reception, setReception] = useState<Reception | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const live = useRef<Receiver | null>(null);
  const nextId = useRef(1);

  // Listening survives switching to the Send tab, and ends with the page.
  useEffect(() => () => live.current?.stop(), []);

  useWakeLock(receiver !== null);

  const onEvent = (event: ReceiverEvent) => {
    switch (event.type) {
      case 'state':
        setState(event.state);
        break;
      case 'sync':
        setProblem(null);
        setView(event.band);
        setReception({ band: event.band, symbols: new Array<undefined>(HEADER_SYMBOLS).fill(undefined), received: 0 });
        break;
      case 'header':
        setReception((r) => r && { ...r, symbols: [...r.symbols.slice(0, HEADER_SYMBOLS), ...new Array<undefined>(event.symbols - HEADER_SYMBOLS).fill(undefined)] });
        break;
      case 'symbol':
        setSnr((old) => (old === null || event.index === 0 ? event.snr : old + 0.2 * (event.snr - old)));
        setReception((r) => {
          if (!r || r.band !== event.band) return r;
          const symbols = r.symbols.slice();
          symbols[event.index] = event.value;
          return { ...r, symbols, received: event.index + 1 };
        });
        break;
      case 'packet': {
        if (!event.ok) {
          setProblem('A message arrived damaged and failed its checksum. Move the devices closer or turn the sender up, then send it again.');
          break;
        }
        if (event.mode === 'offer' || event.mode === 'answer') {
          if (event.mode === 'offer') setProblem('A nearby device wants to send files. Stop here, then open Files and choose Receives files.');
          break;
        }
        const id = nextId.current++;
        const message: Message = {
          id, mode: event.mode, corrected: event.corrected, snr: event.snr, at: new Date(),
          text: new TextDecoder().decode(event.payload),
        };
        setMessages((old) => [message, ...old].slice(0, 20));
        break;
      }
      case 'dropped':
        setProblem(event.reason === 'lost' ? 'The signal faded before the message ended. Send it again.' : 'A sync sweep was heard, but its header was unreadable. Send it again.');
        break;
    }
  };

  const stop = () => {
    live.current?.stop();
    live.current = null;
    setReceiver(null);
    setState('IDLE');
    setSnr(null);
    setReception(null);
  };

  const toggle = async () => {
    if (live.current) {
      stop();
      return;
    }
    if (starting) return;
    setStarting(true);
    setProblem(null);
    try {
      const started = await startReceiver(onEvent, {
        onEnded: () => {
          stop();
          setProblem('The microphone was disconnected or its access was removed.');
        },
      });
      live.current = started;
      setReceiver(started);
    } catch (error) {
      setProblem(microphoneError(error));
    } finally {
      setStarting(false);
    }
  };

  const badge = quality(snr);
  const progress = reception && state !== 'IDLE' ? reception.received / reception.symbols.length : null;
  const forced = receiver?.forcedProcessing ?? [];
  return (
    <>
      <header className="title">
        <h1>Receive by sound</h1>
        <p role="status" data-tone={problem ? 'error' : undefined}>
          {problem ?? (receiver ? STATE_TEXT[state] : 'Nothing is recorded or uploaded: sound is decoded on this device and discarded.')}
        </p>
      </header>
      <div className="columns">
        <section className="panel controls" aria-label="Listener">
          <SonarButton
            label={receiver ? 'Stop' : starting ? 'Starting' : 'Start listening'}
            hint={!receiver ? 'Uses the microphone' : progress !== null ? `${Math.round(progress * 100)}%` : 'Waiting for a sender'}
            active={receiver !== null}
            progress={progress}
            onClick={() => void toggle()}
          />
          <dl className="reading">
            <dt>Signal</dt>
            <dd><span className="badge" data-level={badge.level}>{badge.label}</span></dd>
            <dt>Signal to noise</dt>
            <dd className="num">{snr === null ? '–' : `${snr.toFixed(0)} dB`}</dd>
            <dt>Tones read</dt>
            <dd className="num">{reception ? `${reception.received} of ${reception.symbols.length}` : '–'}</dd>
          </dl>
          {forced.length > 0 && (
            <p className="quiet" data-tone="warning">This browser kept {forced.join(' and ')} on, which can remove near-ultrasonic sound. If nothing arrives, use the audible mode.</p>
          )}
          <Choice legend="Show band" value={view} options={[['ultrasonic', '17–20 kHz'], ['audible', '2–4.5 kHz']]} onChange={setView} />
        </section>
        <section className="panel" aria-label="Signal">
          <h2>Sound reaching the microphone</h2>
          <Spectrogram analyser={receiver?.analyser ?? null} band={view} idle="Start listening to see what the microphone hears." label="Spectrum of the incoming sound" />
          <h2>Frame</h2>
          <SymbolRoll symbols={reception?.symbols ?? []} label="Tones received so far" />
        </section>
        <section className="panel inbox" aria-label="Received messages">
          <h2>Received</h2>
          {messages.length === 0 ? (
            <p className="empty">Messages appear here. They are gone when this page closes.</p>
          ) : (
            <ul className="messages" aria-live="polite">
              {messages.map((m) => <MessageCard key={m.id} message={m} />)}
            </ul>
          )}
        </section>
      </div>
    </>
  );
}
