import { useState } from 'react';
import { FilesPanel } from './components/FilesPanel.tsx';
import { LoopbackPanel } from './components/LoopbackPanel.tsx';
import { ReceiverPanel } from './components/ReceiverPanel.tsx';
import { SenderPanel } from './components/SenderPanel.tsx';

const TABS = [['send', 'Send'], ['receive', 'Receive'], ['files', 'Files']] as const;

type Tab = (typeof TABS)[number][0];

export function App() {
  const [tab, setTab] = useState<Tab>('send');
  const [loopback, setLoopback] = useState(false);
  return (
    <>
      <nav className="bar" aria-label="Main">
        <span className="brand">
          <svg viewBox="0 0 32 32" width="20" height="20" aria-hidden="true">
            <rect x="5" y="13" width="6" height="6" fill="currentColor" />
            <path d="M15 9a9.5 9.5 0 0 1 0 14M21 4a16 16 0 0 1 0 24" fill="none" stroke="var(--accent)" strokeWidth="2.5" />
          </svg>
          Earshot
        </span>
        <div className="tabs" role="tablist" aria-label="Direction">
          {TABS.map(([id, label]) => (
            <button key={id} type="button" role="tab" id={`tab-${id}`} aria-selected={tab === id} aria-controls={`panel-${id}`} onClick={() => setTab(id)}>
              <span>{label}</span>
            </button>
          ))}
        </div>
        <button type="button" className="button" aria-expanded={loopback} aria-label="Loopback test" onClick={() => setLoopback(!loopback)}>
          Loopback<span className="wide">{'\u00a0test'}</span>
        </button>
      </nav>
      <main>
        {loopback && <LoopbackPanel />}
        {/* All stay mounted, so listening and transfers go on in the background. */}
        <div role="tabpanel" id="panel-send" aria-labelledby="tab-send" hidden={tab !== 'send'}><SenderPanel /></div>
        <div role="tabpanel" id="panel-receive" aria-labelledby="tab-receive" hidden={tab !== 'receive'}><ReceiverPanel /></div>
        <div role="tabpanel" id="panel-files" aria-labelledby="tab-files" hidden={tab !== 'files'}><FilesPanel /></div>
      </main>
    </>
  );
}
