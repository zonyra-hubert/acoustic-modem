import { useEffect, useRef, useState } from 'react';
import { audioContext } from '../dsp/audio.ts';
import { BAND_IDS, type BandId } from '../dsp/constants.ts';
import { microphoneError, type Receiver, startReceiver } from '../dsp/receiver.ts';
import { play, type Playback, renderFrame } from '../dsp/transmitter.ts';
import { Choice } from './Choice.tsx';

type Route = 'air' | 'direct';

interface Result {
  id: number;
  route: Route;
  band: BandId;
  outcome: 'decoded' | 'damaged' | 'nothing heard' | 'incomplete';
  wrong: number | null;
  total: number;
  repaired: number | null;
  snr: number | null;
  sync: number | null;
}

const TEST_TEXT = 'The quick brown fox 0123456789';
const BAND_LABEL: Record<BandId, string> = { ultrasonic: 'Near-ultrasonic', audible: 'Audible' };

/** Sends a known message and decodes it on the same device, so one person can check and tune the modem. */
export function LoopbackPanel() {
  const [route, setRoute] = useState<Route>('air');
  const [band, setBand] = useState<BandId>('ultrasonic');
  const [progress, setProgress] = useState<number | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [results, setResults] = useState<Result[]>([]);
  const playing = useRef<Playback | null>(null);
  const cancelled = useRef(false);
  const nextId = useRef(1);

  useEffect(() => () => {
    cancelled.current = true;
    playing.current?.stop();
  }, []);

  const run = async () => {
    setProblem(null);
    setProgress(0);
    cancelled.current = false;
    let receiver: Receiver | null = null;
    try {
      const context = await audioContext();
      const wire = route === 'direct' ? new GainNode(context) : undefined;
      const heard: number[] = [];
      const result: Result = { id: nextId.current++, route, band, outcome: 'nothing heard', wrong: null, total: 0, repaired: null, snr: null, sync: null };
      receiver = await startReceiver((event) => {
        if (event.band !== band) return;
        if (event.type === 'sync') {
          heard.length = 0;
          result.sync = event.quality;
          result.outcome = 'incomplete';
        } else if (event.type === 'symbol') heard[event.index] = event.value;
        else if (event.type === 'packet') {
          const matches = event.ok && new TextDecoder().decode(event.payload) === TEST_TEXT;
          result.outcome = matches ? 'decoded' : 'damaged';
          result.repaired = event.corrected;
          result.snr = event.snr;
        }
      }, wire ? { source: wire } : {});
      const frame = await renderFrame(TEST_TEXT, 'text', band);
      const current = await play(frame, (s) => setProgress(s / frame.buffer.duration), wire);
      playing.current = current;
      await current.done;
      // Let the last of the sound travel through the speaker and microphone buffers.
      await new Promise((r) => setTimeout(r, 700));
      if (cancelled.current) return;
      result.total = frame.symbols.length;
      if (heard.length > 0) result.wrong = frame.symbols.filter((s, i) => heard[i] !== s).length;
      setResults((old) => [result, ...old].slice(0, 8));
    } catch (error) {
      setProblem(microphoneError(error));
    } finally {
      receiver?.stop();
      playing.current = null;
      setProgress(null);
    }
  };

  const stop = () => {
    cancelled.current = true;
    playing.current?.stop();
  };

  const running = progress !== null;
  return (
    <section className="panel loopback" aria-label="Loopback test">
      <header>
        <h2>Loopback test</h2>
        <p>
          Sends a known {TEST_TEXT.length}-byte message and decodes it on this device. Start with the internal route: it checks the
          software alone. If that passes and the air route fails, the speaker, the microphone or the volume is the cause.
        </p>
      </header>
      <div className="loopback-controls">
        <Choice legend="Route" value={route} options={[['air', 'Speaker to microphone'], ['direct', 'Internal (no hardware)']]} onChange={setRoute} disabled={running} />
        <Choice legend="Test sound" value={band} options={BAND_IDS.map((id) => [id, BAND_LABEL[id]] as const)} onChange={setBand} disabled={running} />
        <button type="button" className="button primary" onClick={running ? stop : () => void run()}>
          {running ? `Stop (${Math.round(progress * 100)}%)` : 'Run test'}
        </button>
      </div>
      {problem && <p role="alert" data-tone="error">{problem}</p>}
      {results.length > 0 && (
        <div className="table-frame">
          <table>
            <thead>
              <tr><th>Result</th><th>Route</th><th>Sound</th><th className="num">Wrong tones</th><th className="num">Bits repaired</th><th className="num">Signal to noise</th><th className="num">Sync match</th></tr>
            </thead>
            <tbody>
              {results.map((r) => (
                <tr key={r.id}>
                  <td><span className="badge" data-level={r.outcome === 'decoded' ? 'strong' : 'weak'}>{r.outcome[0]!.toUpperCase() + r.outcome.slice(1)}</span></td>
                  <td>{r.route === 'air' ? 'Speaker to microphone' : 'Internal'}</td>
                  <td>{BAND_LABEL[r.band]}</td>
                  <td className="num">{r.wrong === null ? '–' : `${r.wrong} of ${r.total}`}</td>
                  <td className="num">{r.repaired ?? '–'}</td>
                  <td className="num">{r.snr === null ? '–' : `${r.snr.toFixed(0)} dB`}</td>
                  <td className="num">{r.sync === null ? '–' : `${Math.round(r.sync * 100)}%`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
