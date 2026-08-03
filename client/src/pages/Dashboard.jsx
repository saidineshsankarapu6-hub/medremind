import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api.js';
import { usePatient } from '../patient.js';
import { doseSentence, speak, voiceEnabled } from '../voice.js';
import { Card, Empty, ErrorBox, Loading, StatusPill, formatTime } from '../components/Ui.jsx';

export default function Dashboard() {
  const { patientId, canEdit, displayName, viewing, refreshKey, refresh } = usePatient();
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const spokenRef = useRef(new Set());

  const load = useCallback(async () => {
    setError(null);
    try {
      setData(await api('/doses/today', { patientId }));
    } catch (err) {
      setError(err);
    }
  }, [patientId]);

  useEffect(() => { load(); }, [load, refreshKey]);

  // Poll so a dose logged on another device (or by the reminder buttons)
  // shows up here without a manual reload.
  useEffect(() => {
    const id = setInterval(load, 60_000);
    return () => clearInterval(id);
  }, [load]);

  // Speak a dose the moment it becomes due, once per dose per session.
  useEffect(() => {
    if (!data || viewing || !voiceEnabled()) return;
    const nowMinutes = timeToMinutes(data.serverTime);
    for (const dose of data.doses) {
      const key = `${dose.scheduleId}-${data.date}`;
      if (dose.status !== 'pending') continue;
      if (timeToMinutes(dose.time) > nowMinutes) continue;
      if (spokenRef.current.has(key)) continue;
      spokenRef.current.add(key);
      speak(doseSentence(dose));
      break;
    }
  }, [data, viewing]);

  async function log(dose, status) {
    if (!canEdit) return;
    setBusyId(dose.scheduleId);
    setError(null);
    try {
      const res = await api('/doses/log', {
        method: 'POST',
        patientId,
        body: { scheduleId: dose.scheduleId, status, date: data.date },
      });
      setData((d) => ({ ...d, doses: res.doses, summary: summarise(res.doses) }));
      refresh();
    } catch (err) {
      setError(err);
    } finally {
      setBusyId(null);
    }
  }

  async function undo(dose) {
    if (!canEdit) return;
    setBusyId(dose.scheduleId);
    try {
      const res = await api('/doses/log', {
        method: 'DELETE', patientId, body: { scheduleId: dose.scheduleId, date: data.date },
      });
      setData((d) => ({ ...d, doses: res.doses, summary: summarise(res.doses) }));
      refresh();
    } catch (err) {
      setError(err);
    } finally {
      setBusyId(null);
    }
  }

  if (error && !data) return <ErrorBox error={error} onRetry={load} />;
  if (!data) return <Loading label="Loading today's medicines…" />;

  const { doses, summary, nextDose, lowStock } = data;
  const done = summary.taken + summary.skipped;
  const progress = summary.total ? Math.round((summary.taken / summary.total) * 100) : 0;

  return (
    <>
      <header className="page-head">
        <div>
          <h1>{greeting()}, {displayName.split(' ')[0]}</h1>
          <p className="muted">{longDate(data.date)}</p>
        </div>
      </header>

      <ErrorBox error={error} />

      <Card className="summary">
        <div className="ring" style={{ '--pct': progress }} role="img" aria-label={`${progress}% of today's doses taken`}>
          <span>{progress}<small>%</small></span>
        </div>
        <div className="summary-detail">
          <p className="summary-count">{summary.taken} of {summary.total} taken</p>
          {summary.missed > 0 && <p className="warn">{summary.missed} missed</p>}
          {summary.skipped > 0 && <p className="muted">{summary.skipped} skipped</p>}
          {nextDose
            ? <p className="muted">Next: {nextDose.medicineName} at {formatTime(nextDose.time)}</p>
            : done === summary.total && summary.total > 0
              ? <p className="ok">All done for today</p>
              : null}
        </div>
      </Card>

      {lowStock.length > 0 && (
        <div className="alert warn">
          <strong>Running low.</strong>{' '}
          {lowStock.map((m) => `${m.name} (${m.stockCount} left)`).join(', ')}.{' '}
          <Link to="/medicines">Record a refill</Link>
        </div>
      )}

      {doses.length === 0 ? (
        <Empty
          title="No medicines scheduled today"
          hint={canEdit ? 'Add a medicine and we will remind you at the right time.' : undefined}
          action={canEdit && <Link className="primary button" to="/medicines/new">Add a medicine</Link>}
        />
      ) : (
        <ul className="dose-list">
          {doses.map((dose) => (
            <li key={dose.scheduleId} className={`dose ${dose.status}`}>
              <div className="dose-time">{formatTime(dose.time)}</div>
              <div className="dose-body">
                <div className="dose-title">
                  <strong>{dose.medicineName}</strong>
                  <StatusPill status={dose.status} />
                </div>
                <p className="muted">
                  {[dose.dosage, dose.quantity > 1 ? `${dose.quantity} units` : null, dose.instructions]
                    .filter(Boolean).join(' · ') || 'No extra instructions'}
                </p>
              </div>

              {canEdit && (
                <div className="dose-actions">
                  {dose.isLogged ? (
                    <button type="button" className="ghost" disabled={busyId === dose.scheduleId} onClick={() => undo(dose)}>
                      Undo
                    </button>
                  ) : (
                    <>
                      <button type="button" className="primary small" disabled={busyId === dose.scheduleId} onClick={() => log(dose, 'taken')}>
                        Taken
                      </button>
                      <button type="button" className="ghost small" disabled={busyId === dose.scheduleId} onClick={() => log(dose, 'skipped')}>
                        Skip
                      </button>
                    </>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function summarise(doses) {
  return {
    total: doses.length,
    taken: doses.filter((d) => d.status === 'taken').length,
    skipped: doses.filter((d) => d.status === 'skipped').length,
    missed: doses.filter((d) => d.status === 'missed').length,
    pending: doses.filter((d) => d.status === 'pending').length,
  };
}

function timeToMinutes(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function greeting() {
  const h = new Date().getHours();
  if (h < 12) return 'Good morning';
  if (h < 18) return 'Good afternoon';
  return 'Good evening';
}

function longDate(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, {
    weekday: 'long', day: 'numeric', month: 'long',
  });
}
