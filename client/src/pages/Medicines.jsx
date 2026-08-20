import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api.js';
import { usePatient } from '../patient.js';
import { Card, Empty, ErrorBox, Loading, formatTime } from '../components/Ui.jsx';
import { InteractionList, InteractionDisclaimer } from '../components/Interactions.jsx';
import { PillImage } from '../components/Pill.jsx';

const DAY_LETTERS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

export default function Medicines() {
  const { patientId, canEdit, refresh, viewing, displayName } = usePatient();

  /*
   * Whose medicines are on screen.
   *
   * A caregiver takes medicines of their own, and mixing the two sets would be
   * worse than useless: adding one would land on whichever record happened to
   * be selected, and reading the list would tell you nothing about who takes
   * what. Chosen explicitly and named, exactly as on the History screen.
   */
  const [whose, setWhose] = useState('patient');
  const showingOwn = Boolean(viewing) && whose === 'mine';
  const readingFor = showingOwn ? undefined : patientId;
  const firstName = (n) => (n ?? '').split(' ')[0];
  const [medicines, setMedicines] = useState(null);
  const [error, setError] = useState(null);
  const [refillFor, setRefillFor] = useState(null);
  const [interactions, setInteractions] = useState(null);
  const [checking, setChecking] = useState(false);
  const navigate = useNavigate();

  const load = useCallback(async () => {
    setError(null);
    try {
      const { medicines } = await api('/medicines', { patientId: readingFor });
      setMedicines(medicines);
    } catch (err) {
      setError(err);
    }
  }, [readingFor]);

  useEffect(() => { load(); }, [load]);

  /*
   * Checked whenever the list changes, not on a button. Someone who has to ask
   * whether their medicines clash has to already suspect they might, which is
   * exactly the person least likely to be told anything they did not know.
   */
  const check = useCallback(async () => {
    setChecking(true);
    try {
      setInteractions(await api('/medicines/interactions', { method: 'POST', patientId: readingFor, body: {} }));
    } catch (err) {
      setInteractions({ error: err.message });
    } finally {
      setChecking(false);
    }
  }, [readingFor]);

  useEffect(() => {
    if (medicines && medicines.length >= 2) check();
    else setInteractions(null);
  }, [medicines?.length, check]);

  async function stop(medicine) {
    if (!confirm(`Stop taking ${medicine.name}? Your history is kept.`)) return;
    try {
      await api(`/medicines/${medicine.id}`, { method: 'DELETE', patientId: readingFor });
      await load();
      refresh();
    } catch (err) {
      setError(err);
    }
  }

  if (error && !medicines) return <ErrorBox error={error} onRetry={load} />;
  if (!medicines) return <Loading label="Loading medicines…" />;

  return (
    <>
      <header className="page-head">
        <h1>Medicines</h1>
        {canEdit && (
          <div className="head-actions">
            <Link className="ghost button small" to="/scan">Scan prescription</Link>
            <Link className="primary button small" to={showingOwn ? "/medicines/new?mine=1" : "/medicines/new"}>Add</Link>
          </div>
        )}
      </header>

      <ErrorBox error={error} />

      {viewing && (
        <div className="segmented whose-history" role="tablist">
          <button
            type="button" role="tab" aria-selected={!showingOwn}
            className={!showingOwn ? 'active' : ''}
            onClick={() => setWhose('patient')}
          >
            {firstName(displayName)}’s medicines
          </button>
          <button
            type="button" role="tab" aria-selected={showingOwn}
            className={showingOwn ? 'active' : ''}
            onClick={() => setWhose('mine')}
          >
            My medicines
          </button>
        </div>
      )}

      {/*
        * Above the list, because a warning below it is a warning nobody
        * scrolled to. Shown whenever there are two or more medicines — the
        * person who needs this most is the one who never thought to ask.
        */}
      {medicines.length >= 2 && (
        <section className="interactions-panel">
          <h2 className="section-title">Taking these together</h2>
          <InteractionList result={interactions} busy={checking} onRecheck={check} />
          {interactions?.disclaimer && <InteractionDisclaimer text={interactions.disclaimer} />}
        </section>
      )}

      {/* One column on a phone, two once there is room — see .medicines-grid. */}
      {medicines.length === 0 ? (
        <Empty
          title={showingOwn ? 'You have no medicines' : 'No medicines yet'}
          hint={showingOwn
            ? 'Your own medicines appear here, separately from ' + firstName(displayName) + '’s.'
            : canEdit
              ? 'Add one by hand, or photograph a prescription and let the app fill it in.'
              : 'This patient has no active medicines.'}
          action={canEdit && <Link className="primary button" to={showingOwn ? "/medicines/new?mine=1" : "/medicines/new"}>Add a medicine</Link>}
        />
      ) : (
        <div className="medicines-grid">
        {medicines.map((m) => (
          <Card key={m.id} className="medicine">
            <div className="medicine-head">
              {/* Picture beside the name, so the list can be scanned by eye
                  rather than read line by line. */}
              <div className="medicine-title">
                <PillImage medicine={m} size={48} />
                <div className="medicine-head-text">
                  <h3>{m.name}</h3>
                  <p className="muted">
                    {[m.dosage, m.form, m.instructions].filter(Boolean).join(' · ') || 'No details'}
                  </p>
                </div>
              </div>
              {canEdit && (
                <button type="button" className="ghost small" onClick={() => navigate(`/medicines/${m.id}`)}>
                  Edit
                </button>
              )}
            </div>

            <ul className="schedule-chips">
              {m.schedules.map((s) => (
                <li key={s.id}>
                  <strong>{formatTime(s.time)}</strong>
                  {s.daysMask !== 127 && <span className="days">{describeDays(s.daysMask)}</span>}
                  {s.quantity !== 1 && <span className="days">×{s.quantity}</span>}
                </li>
              ))}
            </ul>

            <div className="medicine-foot">
              <span className="muted">
                {m.endDate ? `Until ${m.endDate}` : 'Ongoing'}
                {m.stockCount !== null && ` · ${m.stockCount} left`}
              </span>
              {canEdit && (
                <span className="row-actions">
                  {m.stockCount !== null && (
                    <button type="button" className="ghost small" onClick={() => setRefillFor(m)}>Refill</button>
                  )}
                  <button type="button" className="ghost small danger" onClick={() => stop(m)}>Stop</button>
                </span>
              )}
            </div>
          </Card>
        ))}
        </div>
      )}

      {refillFor && (
        <RefillDialog
          medicine={refillFor}
          patientId={patientId}
          onClose={() => setRefillFor(null)}
          onDone={async () => { setRefillFor(null); await load(); refresh(); }}
        />
      )}
    </>
  );
}

function RefillDialog({ medicine, patientId, onClose, onDone }) {
  const [amount, setAmount] = useState(30);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api(`/medicines/${medicine.id}/refill`, {
        method: 'POST', patientId, body: { amount: Number(amount) },
      });
      onDone();
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form className="card modal" onClick={(e) => e.stopPropagation()} onSubmit={submit}>
        <h3>Refill {medicine.name}</h3>
        <p className="muted">Currently {medicine.stockCount} left.</p>
        <ErrorBox error={error} />
        <label>
          How many units did you add?
          <input type="number" min="1" step="1" value={amount} onChange={(e) => setAmount(e.target.value)} autoFocus />
        </label>
        <div className="modal-actions">
          <button type="button" className="ghost" onClick={onClose}>Cancel</button>
          <button type="submit" className="primary" disabled={busy}>{busy ? 'Saving…' : 'Add stock'}</button>
        </div>
      </form>
    </div>
  );
}

function describeDays(mask) {
  return DAY_LETTERS.map((letter, i) => (mask & (1 << i) ? letter : '·')).join('');
}
