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
        <div
          key={`${p.a}-${p.b}-${i}`}
          className={`interaction sev-${p.severity} conf-${p.confidence}`}
        >
          <div className="interaction-head">
            <span className={`pill ${p.severity === 'severe' ? 'missed' : 'pending'}`}>
              {p.confidence === 'high' ? SEVERITY_LABEL[p.severity] : 'Check'}
            </span>
            <h4>{headline(p)}</h4>
          </div>

          <p>{p.whatHappens}</p>

          {p.separationHours && (
            <p className="interaction-gap">
              <strong>Leave about {p.separationHours} hour{p.separationHours > 1 ? 's' : ''} between them.</strong>
              {p.sharedTimes?.length > 0 && (
                <> They are both set for {p.sharedTimes.join(' and ')} at the moment.</>
              )}
            </p>
          )}

          {p.advice && <p className="muted">{p.advice}</p>}

          {p.confidence !== 'high' && (
            <p className="hint">
              This one is uncertain — check with your pharmacist before changing anything.
            </p>
          )}
        </div>
      ))}

      {result.notes && <p className="muted section-note">{result.notes}</p>}
    </>
  );
}

export function InteractionDisclaimer({ text }) {
  return <p className="hint interaction-disclaimer">{text}</p>;
}
