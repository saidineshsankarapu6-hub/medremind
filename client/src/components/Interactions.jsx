/*
 * Drug interaction warnings.
 *
 * The hardest part of this screen is tone. A warning that overstates its own
 * certainty gets dismissed, and once someone learns to dismiss these they
 * dismiss the one that mattered. So a finding the model is sure of is stated
 * plainly, and one it is unsure of is phrased as a question to put to a
 * pharmacist — the difference is visible at a glance, before any of the words
 * are read.
 *
 * Nothing here ever tells someone to stop taking a medicine. Every one of them
 * was prescribed by a person who examined the patient.
 */

import { useEffect, useState } from 'react';
import { speak, voiceEnabled } from '../voice.js';
import { formatTime } from './Ui.jsx';

const SEVERITY_LABEL = {
  severe: 'Serious',
  moderate: 'Worth checking',
  minor: 'Minor',
};

/*
 * The badge beside it already carries the severity, so repeating it here read
 * as "Serious  Serious: Aspirin with Warfarin". The heading names the pair;
 * the badge says how much to worry.
 */
function headline(pair) {
  if (pair.confidence === 'high') return `${pair.a} with ${pair.b}`;
  return `${pair.a} with ${pair.b} — worth asking about`;
}

export function InteractionList({ result, busy, onRecheck }) {
  if (busy) return <p className="muted">Checking your medicines…</p>;
  if (!result) return null;

  if (result.unavailable) {
    return (
      <div className="alert info">
        Interaction checking needs the AI key that also powers prescription
        scanning. Without it this cannot be checked — ask your pharmacist
        instead.
      </div>
    );
  }

  if (result.error) {
    return (
      <div className="alert warn">
        <strong>The check did not finish.</strong> {result.error}{' '}
        {onRecheck && <button type="button" className="linkish" onClick={onRecheck}>Try again</button>}
      </div>
    );
  }

  const pairs = result.pairs ?? [];

  if (result.checked < 2) {
    return <p className="muted">Interactions are checked once you have two or more medicines.</p>;
  }

  if (pairs.length === 0) {
    return (
      <div className="alert info">
        {/*
          * Deliberately not "no interactions". The check can miss things, and
          * an all-clear nobody verified is the most dangerous sentence this
          * screen could print.
          */}
        <strong>Nothing known was found</strong> between your {result.checked} medicines.
        That is not a guarantee — your pharmacist can check properly.
      </div>
    );
  }

  return (
    <>
      {pairs.map((p, i) => (
        <InteractionCard key={`${p.a}-${p.b}-${i}`} pair={p} />
      ))}

      {result.notes && <p className="muted section-note">{result.notes}</p>}
    </>
  );
}

/**
 * One warning.
 *
 * Built so that somebody who cannot read it still gets it. Three things carry
 * the meaning before any sentence does: the colour of the card, a symbol that
 * means danger without being a word, and a speaker button that reads the
 * warning aloud in ordinary language. The plain line comes first and largest;
 * the clinical sentence is kept underneath for whoever wants it.
 */
function InteractionCard({ pair: p }) {
  const [spoken, setSpoken] = useState(false);

  /*
   * A serious warning speaks itself once, if the patient has voice turned on.
   * Somebody who cannot read the screen would otherwise have to know to press
   * a button they cannot read either — which is no warning at all.
   */
  useEffect(() => {
    if (spoken || p.severity !== 'severe' || !voiceEnabled()) return;
    setSpoken(true);
    speak(spokenText(p));
  }, [p, spoken]);

  return (
    <div className={`interaction sev-${p.severity} conf-${p.confidence}`}>
      <div className="interaction-head">
        <span className="interaction-symbol" aria-hidden="true">
          {p.severity === 'severe' ? <StopIcon /> : <WarnIcon />}
        </span>

        <div className="interaction-title">
          <span className={`pill ${p.severity === 'severe' ? 'missed' : 'pending'}`}>
            {p.confidence === 'high' ? SEVERITY_LABEL[p.severity] : 'Check'}
          </span>
          <h4>{headline(p)}</h4>
        </div>

        <button
          type="button"
          className="speak-button"
          onClick={() => speak(spokenText(p), { force: true })}
          aria-label="Read this warning aloud"
          title="Read aloud"
        >
          <SpeakerIcon />
        </button>
      </div>

      {/* The line written to be understood, not the line written to be correct. */}
      <p className="interaction-simple">{p.simple || p.whatHappens}</p>

      {/*
        * Two clock times beat "leave four hours", which is arithmetic somebody
        * has to do before they can act on it.
        */}
      {p.suggestion && (
        <div className="interaction-gap">
          <span className="gap-time">{formatTime(p.suggestion.first)}</span>
          <span className="gap-arrow" aria-hidden="true">→</span>
          <span className="gap-time">{formatTime(p.suggestion.second)}</span>
          <span className="gap-words">
            Take one at {formatTime(p.suggestion.first)}, the other at{' '}
            {formatTime(p.suggestion.second)}.
            {p.suggestion.nextDay && ' That falls late — ask about moving the first one earlier.'}
          </span>
        </div>
      )}

      {!p.suggestion && p.separationHours > 0 && (
        <p className="interaction-gap">
          <strong>Leave {p.separationHours} hour{p.separationHours > 1 ? 's' : ''} between them.</strong>
        </p>
      )}

      <details className="interaction-more">
        <summary>More detail</summary>
        <p>{p.whatHappens}</p>
        {p.advice && <p className="muted">{p.advice}</p>}
        {p.sharedTimes?.length > 0 && (
          <p className="muted">Both are set for {p.sharedTimes.join(' and ')} at the moment.</p>
        )}
      </details>

      {p.confidence !== 'high' && (
        <p className="hint">
          This one is not certain — please check with your pharmacist.
        </p>
      )}
    </div>
  );
}

/** What gets read aloud: the plain line, with the timing if there is one. */
function spokenText(p) {
  const parts = [p.simple || p.whatHappens];
  if (p.suggestion) {
    parts.push(`Take one at ${speakTime(p.suggestion.first)}, and the other at ${speakTime(p.suggestion.second)}.`);
  } else if (p.separationHours > 0) {
    parts.push(`Leave ${p.separationHours} hours between them.`);
  }
  if (p.confidence !== 'high') parts.push('This is not certain. Please ask your pharmacist.');
  return parts.filter(Boolean).join(' ');
}

/** "08:00" spoken as "8 o'clock", not "zero eight hundred". */
function speakTime(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  const period = h < 12 ? 'in the morning' : h < 17 ? 'in the afternoon' : 'in the evening';
  return m === 0 ? `${hour12} o'clock ${period}` : `${hour12} ${m} ${period}`;
}

/* Symbols rather than words, for the part that has to land without reading. */
const stroke = {
  fill: 'none', stroke: 'currentColor', strokeWidth: 2,
  strokeLinecap: 'round', strokeLinejoin: 'round',
};

function StopIcon() {
  return (
    <svg viewBox="0 0 24 24" width="26" height="26" {...stroke}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7.5v5.5M12 16.3v.2" />
    </svg>
  );
}

function WarnIcon() {
  return (
    <svg viewBox="0 0 24 24" width="26" height="26" {...stroke}>
      <path d="M12 3.8 21 19.5H3z" />
      <path d="M12 10v3.6M12 16.6v.2" />
    </svg>
  );
}

function SpeakerIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" {...stroke}>
      <path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4z" />
      <path d="M15.5 9.5a3.5 3.5 0 0 1 0 5M18 7a7 7 0 0 1 0 10" />
    </svg>
  );
}

export function InteractionDisclaimer({ text }) {
  return <p className="hint interaction-disclaimer">{text}</p>;
}
