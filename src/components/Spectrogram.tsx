import { useEffect, useRef } from 'react';
import { BANDS, type BandId } from '../dsp/constants.ts';

/** Level range drawn, in dBFS per FFT bin. */
const FLOOR_DB = -110;
const CEILING_DB = -35;
const BAR_SHARE = 0.36;
const ROW_PX = 2;
const COLUMNS = 160;

/** Waterfall colours: ground to cyan to white, one hue. */
const RAMP = Array.from({ length: 64 }, (_, i) => {
  const t = i / 63;
  const mix = (a: number, b: number, k: number) => Math.round(a + (b - a) * k);
  const [from, to, k] = t < 0.7 ? ([[19, 18, 23], [60, 198, 220], t / 0.7] as const) : ([[60, 198, 220], [255, 255, 255], (t - 0.7) / 0.3] as const);
  return `rgb(${mix(from[0], to[0], k)},${mix(from[1], to[1], k)},${mix(from[2], to[2], k)})`;
});

interface Props {
  analyser: AnalyserNode | null;
  band: BandId;
  /** Shown over the empty plot while nothing is running. */
  idle: string;
  label: string;
}

const kHz = (hz: number) => `${hz / 1000}`;

/** Live spectrum, zoomed to one band: level bars above, the last few seconds falling below. */
export function Spectrogram({ analyser, band, idle, label }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const { view, tones, eot } = BANDS[band];

  useEffect(() => {
    const canvas = canvasRef.current!;
    const g = canvas.getContext('2d', { alpha: false })!;
    const [low, high] = BANDS[band].view;
    let raf = 0;
    const resize = () => {
      const scale = Math.min(2, window.devicePixelRatio || 1);
      const width = Math.round(canvas.clientWidth * scale);
      const height = Math.round(canvas.clientHeight * scale);
      if (width === 0 || (canvas.width === width && canvas.height === height)) return;
      canvas.width = width;
      canvas.height = height;
      g.fillStyle = RAMP[0]!;
      g.fillRect(0, 0, width, height);
    };
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    resize();
    g.fillStyle = RAMP[0]!;
    g.fillRect(0, 0, canvas.width, canvas.height);

    if (analyser) {
      const bins = new Float32Array(analyser.frequencyBinCount);
      const perBin = analyser.context.sampleRate / analyser.fftSize;
      const draw = () => {
        raf = requestAnimationFrame(draw);
        const { width, height } = canvas;
        if (width === 0 || canvas.clientWidth === 0) return;
        analyser.getFloatFrequencyData(bins);
        const barHeight = Math.round(height * BAR_SHARE);
        const top = barHeight + 2;
        g.drawImage(canvas, 0, top, width, height - top - ROW_PX, 0, top + ROW_PX, width, height - top - ROW_PX);
        g.fillStyle = RAMP[0]!;
        g.fillRect(0, 0, width, top);
        for (let c = 0; c < COLUMNS; c++) {
          const from = Math.floor((low + ((high - low) * c) / COLUMNS) / perBin);
          const to = Math.max(from + 1, Math.ceil((low + ((high - low) * (c + 1)) / COLUMNS) / perBin));
          let db = -Infinity;
          for (let i = from; i < to; i++) db = Math.max(db, bins[i] ?? -Infinity);
          const level = Math.max(0, Math.min(1, (db - FLOOR_DB) / (CEILING_DB - FLOOR_DB)));
          const x = Math.round((c * width) / COLUMNS);
          const w = Math.round(((c + 1) * width) / COLUMNS) - x;
          g.fillStyle = RAMP[Math.round(level * 63)]!;
          g.fillRect(x, top, w, ROW_PX);
          g.fillStyle = '#3cc6dc';
          const h = Math.round(level * (barHeight - 4));
          g.fillRect(x, barHeight - h, Math.max(1, w - 1), h);
        }
      };
      raf = requestAnimationFrame(draw);
    }
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [analyser, band]);

  const at = (hz: number) => `${((hz - view[0]) / (view[1] - view[0])) * 100}%`;
  const ticks: number[] = [];
  for (let f = view[0]; f <= view[1]; f += 500) ticks.push(f);

  return (
    <figure className="spectrum" aria-label={label} data-ui>
      <div className="tone-row" aria-hidden="true">
        {tones.map((f, i) => (
          <span key={f} style={{ left: at(f) }}>{i.toString(2).padStart(2, '0')}</span>
        ))}
        <span style={{ left: at(eot) }}>End</span>
      </div>
      <div className="plot">
        <canvas ref={canvasRef} />
        {!analyser && <p>{idle}</p>}
      </div>
      <div className="axis" aria-hidden="true">
        {ticks.map((f, i) => (
          <span key={f} style={{ left: at(f) }} data-edge={i === 0 ? 'start' : i === ticks.length - 1 ? 'end' : undefined}>
            {kHz(f)}{i === ticks.length - 1 ? ' kHz' : ''}
          </span>
        ))}
      </div>
    </figure>
  );
}
