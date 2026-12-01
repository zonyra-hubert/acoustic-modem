import { memo, useId } from 'react';
import { CHIRP_SECONDS, EOT_SECONDS, SYMBOL_SECONDS } from '../dsp/constants.ts';
import { frameTiming } from '../dsp/modulator.ts';
import { HEADER_SYMBOLS } from '../dsp/packet.ts';

type Symbols = readonly (number | undefined)[];

const WIDTH = 1000;
const HEIGHT = 96;
const LANE = HEIGHT / 4;
const CRC_SYMBOLS = 14;

/** Maps seconds in the frame to x: the sweep starts at 0 and the end tone stops at WIDTH. */
function scale(symbolCount: number) {
  const timing = frameTiming(symbolCount);
  const end = timing.eot + EOT_SECONDS;
  return { timing, x: (t: number) => ((t - timing.chirp) / (end - timing.chirp)) * WIDTH };
}

const Marks = memo(function Marks({ symbols }: { symbols: Symbols }) {
  const { timing, x } = scale(symbols.length);
  const sweepEnd = x(timing.chirp + CHIRP_SECONDS);
  return (
    <>
      <polygon data-part="frame" points={`0,${HEIGHT} ${sweepEnd},0 ${sweepEnd},${LANE * 0.7} 0,${HEIGHT}`} />
      {symbols.map((value, i) => {
        if (value === undefined) return null;
        const from = x(timing.symbols + i * SYMBOL_SECONDS);
        const to = x(timing.symbols + (i + 1) * SYMBOL_SECONDS);
        return (
          <rect
            key={i}
            data-part={i < HEADER_SYMBOLS || i >= symbols.length - CRC_SYMBOLS ? 'frame' : 'payload'}
            x={from}
            width={(to - from) * 0.88}
            y={(3 - value) * LANE + 5}
            height={LANE - 10}
          />
        );
      })}
      <rect data-part="frame" x={x(timing.eot)} width={WIDTH - x(timing.eot)} y={4} height={HEIGHT - 8} opacity={symbols.at(-1) === undefined ? 0 : 1} />
    </>
  );
});

interface Props {
  /** Symbol values; undefined ones are not known yet. */
  symbols: Symbols;
  /** Playback position in seconds, when sending. */
  position?: number | null;
  label: string;
}

/** The frame itself, drawn to scale: sync sweep, every symbol on its tone's lane, end tone. */
export function SymbolRoll({ symbols, position = null, label }: Props) {
  const clip = useId();
  const played = position === null ? 0 : Math.max(0, Math.min(WIDTH, scale(symbols.length).x(position)));
  return (
    <figure className="roll" data-ui>
      <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" role="img" aria-label={label}>
        {[1, 2, 3].map((i) => (
          <line key={i} x1="0" x2={WIDTH} y1={i * LANE} y2={i * LANE} className="lane" />
        ))}
        {symbols.length > 0 && <Marks symbols={symbols} />}
        {symbols.length > 0 && position !== null && (
          <>
            <clipPath id={clip}><rect x="0" y="0" width={played} height={HEIGHT} /></clipPath>
            <g className="played" clipPath={`url(#${clip})`}><Marks symbols={symbols} /></g>
          </>
        )}
      </svg>
    </figure>
  );
}
