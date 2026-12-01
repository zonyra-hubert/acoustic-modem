import { useEffect, useMemo, useRef, useState } from 'react';
import { type BandId, MAX_PAYLOAD_BYTES } from '../dsp/constants.ts';
import { airtime } from '../dsp/modulator.ts';
import { encodePacket, type Mode } from '../dsp/packet.ts';
import { play, type Playback, renderFrame } from '../dsp/transmitter.ts';
import { byteLength, type Encryption, fits, formatWifi, modeOf } from '../lib/payload.ts';
import { Choice } from './Choice.tsx';
import { SonarButton } from './SonarButton.tsx';
import { Spectrogram } from './Spectrogram.tsx';
import { SymbolRoll } from './SymbolRoll.tsx';

type Input = 'text' | 'wifi';

const BAND_OPTIONS = [['ultrasonic', 'Near-ultrasonic (silent)'], ['audible', 'Audible (long range)']] as const;

/** Encoded once per message, because the panel re-renders on every frame while it plays. */
function useSymbols(payload: string, mode: Mode): number[] {
  return useMemo(() => (payload ? encodePacket(new TextEncoder().encode(payload), mode) : []), [payload, mode]);
}

export function SenderPanel() {
  const [input, setInput] = useState<Input>('text');
  const [text, setText] = useState('');
  const [ssid, setSsid] = useState('');
  const [password, setPassword] = useState('');
  const [encryption, setEncryption] = useState<Encryption>('WPA');
  const [band, setBand] = useState<BandId>('ultrasonic');
  const [position, setPosition] = useState<number | null>(null);
  const [analyser, setAnalyser] = useState<AnalyserNode | null>(null);
  const [sending, setSending] = useState(false);
  const [note, setNote] = useState<{ tone: 'plain' | 'error'; text: string } | null>(null);
  const playback = useRef<Playback | null>(null);

  useEffect(() => () => playback.current?.stop(), []);

  const incomplete = input === 'text' ? text.trim() === '' : ssid === '' || (encryption !== 'nopass' && password === '');
  const payload = input === 'text' ? text.trim() : formatWifi({ ssid, password, encryption });
  const mode = input === 'wifi' ? 'wifi' : modeOf(payload);
  const bytes = byteLength(payload);
  const sendable = !incomplete && fits(bytes);
  const seconds = airtime(bytes);
  const symbols = useSymbols(sendable ? payload : '', mode);

  const send = async () => {
    if (playback.current) {
      playback.current.stop();
      return;
    }
    if (sending) return;
    setSending(true);
    setNote(null);
    try {
      const frame = await renderFrame(payload, mode, band);
      const current = await play(frame, setPosition);
      playback.current = current;
      setAnalyser(current.analyser);
      const finished = await current.done;
      setNote({ tone: 'plain', text: finished ? `Sent ${bytes} bytes in ${frame.buffer.duration.toFixed(1)} s. Nothing confirms that it arrived, so check the other screen.` : 'Stopped before the end. The other device cannot decode a partial message.' });
    } catch (error) {
      setNote({ tone: 'error', text: `Could not play the message: ${error instanceof Error ? error.message : String(error)}` });
    } finally {
      playback.current = null;
      setAnalyser(null);
      setPosition(null);
      setSending(false);
    }
  };

  const status = incomplete
    ? input === 'text' ? 'Type a message to see how long it takes to play.' : 'Fill in the network to see how long it takes to play.'
    : !sendable
      ? `${bytes} bytes is too long. A message holds up to ${MAX_PAYLOAD_BYTES}.`
      : `${bytes} of ${MAX_PAYLOAD_BYTES} bytes, ${seconds.toFixed(1)} s to play.`;

  return (
    <>
      <header className="title">
        <h1>Send by sound</h1>
        <p role="status" data-tone={!incomplete && !sendable ? 'error' : undefined}>{status}</p>
      </header>
      <div className="columns">
        <section className="panel controls" aria-label="Message">
          <Choice legend="Content" value={input} options={[['text', 'Text or link'], ['wifi', 'Wi-Fi login']]} onChange={setInput} disabled={sending} />
          {input === 'text' ? (
            <div className="field">
              <label htmlFor="message">Message</label>
              <textarea id="message" rows={4} value={text} disabled={sending} onChange={(e) => setText(e.target.value)} placeholder="Text or https:// link" />
            </div>
          ) : (
            <div className="wifi">
              <div className="field">
                <label htmlFor="ssid">Network name</label>
                <input id="ssid" value={ssid} disabled={sending} autoComplete="off" autoCapitalize="none" spellCheck={false} onChange={(e) => setSsid(e.target.value)} />
              </div>
              <div className="field">
                <label htmlFor="security">Security</label>
                <select id="security" value={encryption} disabled={sending} onChange={(e) => setEncryption(e.target.value as Encryption)}>
                  <option value="WPA">WPA, WPA2 or WPA3</option>
                  <option value="WEP">WEP</option>
                  <option value="nopass">None (open)</option>
                </select>
              </div>
              {encryption !== 'nopass' && (
                <div className="field">
                  <label htmlFor="password">Password</label>
                  <input id="password" value={password} disabled={sending} autoComplete="off" autoCapitalize="none" spellCheck={false} onChange={(e) => setPassword(e.target.value)} />
                </div>
              )}
              <p className="quiet">The sound is not encrypted. Any device in earshot running Earshot can read this password.</p>
            </div>
          )}
          <Choice legend="Sound" value={band} options={BAND_OPTIONS} onChange={setBand} disabled={sending} />
          <SonarButton
            label={sending ? 'Stop' : 'Send'}
            hint={sending ? `${Math.round(((position ?? 0) / seconds) * 100)}%` : sendable ? `${seconds.toFixed(1)} s` : 'Nothing to send'}
            active={sending}
            progress={sending ? Math.min(1, (position ?? 0) / seconds) : null}
            disabled={!sendable}
            onClick={() => void send()}
          />
        </section>
        <section className="panel" aria-label="Signal">
          <h2>Sound leaving the speaker</h2>
          <Spectrogram analyser={analyser} band={band} idle="The spectrum appears while a message plays." label="Spectrum of the outgoing sound" />
          <h2>Frame</h2>
          <SymbolRoll symbols={symbols} position={sending ? position ?? 0 : null} label="Tones of this message in order" />
          <p className="quiet" role="status" data-tone={note?.tone === 'error' ? 'error' : undefined}>
            {note?.text ?? 'A sync sweep, then 25 tones a second, each carrying two bits. Turn the volume up before sending.'}
          </p>
        </section>
      </div>
    </>
  );
}
