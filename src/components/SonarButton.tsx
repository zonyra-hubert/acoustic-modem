interface Props {
  label: string;
  hint: string;
  /** Rings move while the modem is busy. */
  active: boolean;
  /** 0 to 1 draws the progress ring; null hides it. */
  progress?: number | null;
  disabled?: boolean;
  onClick: () => void;
}

const R = 88;
const LENGTH = 2 * Math.PI * R;

/** The round sonar control: start and stop in the middle, progress around it, pulses while active. */
export function SonarButton({ label, hint, active, progress = null, disabled, onClick }: Props) {
  return (
    <div className="sonar" data-active={active || undefined}>
      <svg viewBox="0 0 240 240" aria-hidden="true">
        <circle cx="120" cy="120" r="118" className="range" />
        <circle cx="120" cy="120" r="103" className="range" />
        {active && [0, 1, 2].map((i) => <circle key={i} cx="120" cy="120" r="118" className="pulse" style={{ animationDelay: `${i * 0.8}s` }} />)}
        <circle cx="120" cy="120" r={R} className="track" />
        {progress !== null && (
          <circle cx="120" cy="120" r={R} className="progress" strokeDasharray={LENGTH} strokeDashoffset={LENGTH * (1 - progress)} transform="rotate(-90 120 120)" />
        )}
      </svg>
      <button type="button" onClick={onClick} disabled={disabled}>
        <span className="sonar-label">{label}</span>
        <span className="sonar-hint">{hint}</span>
      </button>
    </div>
  );
}
