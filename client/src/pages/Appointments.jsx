import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api.js';
import { usePatient } from '../patient.js';
import { Card, Empty, ErrorBox, Loading, daysUntil, formatDate } from '../components/Ui.jsx';

/*
 * Doctor appointments, and the medicines that are about to need one.
 *
 * The two live on the same screen deliberately: the usual reason to see a
 * doctor is that a prescription is running out, so the prompt belongs exactly
 * where the appointment gets booked rather than buried in a notification the
 * patient has already dismissed.
 */
export default function Appointments() {
  const { patientId, canEdit, refresh } = usePatient();
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [editing, setEditing] = useState(null); // appointment object, or 'new'
  const [busyId, setBusyId] = useState(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setData(await api('/appointments', { patientId }));
    } catch (err) {
      setError(err);
    }
  }, [patientId]);

  useEffect(() => { load(); }, [load]);

  async function setStatus(appt, status) {
    setBusyId(appt.id);
    try {
      await api(`/appointments/${appt.id}/status`, { method: 'PATCH', patientId, body: { status } });
      await load();
      refresh();
    } catch (err) {
      setError(err);
    } finally {
      setBusyId(null);
    }
  }

  async function remove(appt) {
    if (!confirm(`Remove the appointment with ${appt.doctorName}?`)) return;
    setBusyId(appt.id);
    try {
      await api(`/appointments/${appt.id}`, { method: 'DELETE', patientId });
      await load();
      refresh();
    } catch (err) {
      setError(err);
    } finally {
      setBusyId(null);
    }
  }

  if (error && !data) return <ErrorBox error={error} onRetry={load} />;
  if (!data) return <Loading label="Loading appointments…" />;

  const { upcoming, runningOut, untracked = [], today } = data;

  return (
    <>
      <header className="page-head">
        <h1>Appointments</h1>
        {canEdit && (
          <button type="button" className="primary button small" onClick={() => setEditing('new')}>
            Add appointment
          </button>
        )}
      </header>

      <ErrorBox error={error} />

      {runningOut.length > 0 && (
        <Card className="consult-card">
          <div className="consult-head">
            <span className="consult-icon" aria-hidden="true"><PillIcon /></span>
            <div>
              <h3>Time to see your doctor</h3>
              <p className="muted">
                {runningOut.length === 1 ? 'A medicine is' : 'Some medicines are'} running out.
                Book a repeat prescription before you run dry.
              </p>
            </div>
          </div>

          <ul className="consult-list">
            {runningOut.map((r) => (
              <li key={r.medicineId} className={r.daysLeft <= 2 ? 'urgent' : ''}>
                <div>
                  <strong>{r.medicineName}</strong>
                  {r.dosage && <span className="muted"> · {r.dosage}</span>}
                  <p className="muted">
                    {r.stockCount} left · about {r.perDay}/day
                    {r.runsOut && ` · runs out ${formatDate(r.runsOut, today)}`}
                  </p>
                </div>
                <span className={`pill ${r.daysLeft <= 2 ? 'missed' : 'pending'}`}>
                  {r.daysLeft <= 0 ? 'out' : `${r.daysLeft}d`}
                </span>
              </li>
            ))}
          </ul>

          {canEdit && (
            <button
              type="button" className="primary"
              onClick={() => setEditing({ prefill: runningOut[0] })}
            >
              Book an appointment
            </button>
          )}
        </Card>
      )}

      {untracked.length > 0 && (
        <div className="alert warn">
          <strong>
            {untracked.length === 1 ? 'One medicine has' : `${untracked.length} medicines have`}
            {' '}no unit count.
          </strong>{' '}
          MedRemind cannot tell when {untracked.length === 1 ? 'it runs' : 'they run'} out, so it
          will not warn you to see your doctor. Add the number on{' '}
          {untracked.map((m, i) => (
            <span key={m.medicineId}>
              {i > 0 && ', '}
              <Link to={`/medicines/${m.medicineId}`}>{m.medicineName}</Link>
            </span>
          ))}.
        </div>
      )}

      {upcoming.length === 0 ? (
        <Empty
          title="No appointments booked"
          hint={canEdit
            ? 'Add one and you will be reminded two days beforehand, and again on the morning.'
            : 'This patient has no upcoming appointments.'}
          action={canEdit && (
            <button type="button" className="primary" onClick={() => setEditing('new')}>
              Add appointment
            </button>
          )}
        />
      ) : (
        <ul className="appt-list">
          {upcoming.map((a) => {
            const days = daysUntil(today, a.date);
            return (
              <li key={a.id} className={`appt ${days <= 0 ? 'today' : days <= a.remindDaysBefore ? 'soon' : ''}`}>
                <div className="appt-when">
                  <span className="appt-day">{dayNumber(a.date)}</span>
                  <span className="appt-month">{monthShort(a.date)}</span>
                </div>

                <div className="appt-body">
                  <div className="appt-head">
                    <h3>{a.doctorName}</h3>
                    <span className={`pill ${days <= 0 ? 'missed' : days <= a.remindDaysBefore ? 'pending' : ''}`}>
                      {days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`}
                    </span>
                  </div>
                  <p className="muted">
                    {[a.specialty, a.time && formatTime12(a.time), a.location].filter(Boolean).join(' · ')
                      || 'No further details'}
                  </p>
                  {a.notes && <p className="appt-notes">{a.notes}</p>}
                  <p className="hint">
                    Reminder {a.remindDaysBefore === 0 ? 'on the day' : `${a.remindDaysBefore} days before`}
                  </p>

                  {canEdit && (
                    <div className="appt-actions">
                      <button type="button" className="ghost small" disabled={busyId === a.id}
                        onClick={() => setStatus(a, 'done')}>Attended</button>
                      <button type="button" className="ghost small" disabled={busyId === a.id}
                        onClick={() => setEditing(a)}>Edit</button>
                      <button type="button" className="ghost small danger" disabled={busyId === a.id}
                        onClick={() => remove(a)}>Remove</button>
                    </div>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {editing && (
        <AppointmentDialog
          appointment={editing === 'new' || editing.prefill ? null : editing}
          prefill={editing?.prefill ?? null}
          today={today}
          patientId={patientId}
          onClose={() => setEditing(null)}
          onSaved={async () => { setEditing(null); await load(); refresh(); }}
        />
      )}
    </>
  );
}

function AppointmentDialog({ appointment, prefill, today, patientId, onClose, onSaved }) {
  const [form, setForm] = useState(() => ({
    doctorName: appointment?.doctorName ?? '',
    specialty: appointment?.specialty ?? '',
    date: appointment?.date ?? '',
    time: appointment?.time ?? '',
    location: appointment?.location ?? '',
    notes: appointment?.notes
      ?? (prefill ? `Repeat prescription for ${prefill.medicineName}` : ''),
    remindDaysBefore: appointment?.remindDaysBefore ?? 2,
  }));
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  function set(field) {
    return (e) => setForm((f) => ({ ...f, [field]: e.target.value }));
  }

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const body = { ...form, remindDaysBefore: Number(form.remindDaysBefore) };
      if (appointment) await api(`/appointments/${appointment.id}`, { method: 'PUT', patientId, body });
      else await api('/appointments', { method: 'POST', patientId, body });
      onSaved();
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form className="card modal appt-modal" onClick={(e) => e.stopPropagation()} onSubmit={submit}>
        <h3>{appointment ? 'Edit appointment' : 'New appointment'}</h3>
        <ErrorBox error={error} />

        <label>
          Doctor or clinic
          <input value={form.doctorName} onChange={set('doctorName')} required
            placeholder="Dr Rao / City Clinic" autoFocus />
        </label>

        <label>
          Reason or speciality <span className="muted">(optional)</span>
          <input value={form.specialty} onChange={set('specialty')} placeholder="Diabetes review" />
        </label>

        <div className="field-row">
          <label>
            Date
            <input type="date" value={form.date} onChange={set('date')} required min={today} />
          </label>
          <label>
            Time <span className="muted">(optional)</span>
            <input type="time" value={form.time} onChange={set('time')} />
          </label>
        </div>

        <label>
          Where <span className="muted">(optional)</span>
          <input value={form.location} onChange={set('location')} placeholder="Apollo Clinic, Banjara Hills" />
        </label>

        <label>
          Remind me
          <select value={form.remindDaysBefore} onChange={set('remindDaysBefore')}>
            <option value={0}>On the day only</option>
            <option value={1}>1 day before</option>
            <option value={2}>2 days before</option>
            <option value={3}>3 days before</option>
            <option value={7}>1 week before</option>
          </select>
        </label>
        <p className="hint">
          You are always reminded on the morning of the appointment as well.
        </p>

        <label>
          Notes <span className="muted">(optional)</span>
          <input value={form.notes} onChange={set('notes')} placeholder="Bring previous reports" />
        </label>

        <div className="modal-actions">
          <button type="button" className="ghost" onClick={onClose}>Cancel</button>
          <button type="submit" className="primary" disabled={busy}>
            {busy ? 'Saving…' : appointment ? 'Save changes' : 'Add appointment'}
          </button>
        </div>
      </form>
    </div>
  );
}

function PillIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor"
      strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2.5" y="8.5" width="19" height="10" rx="5" transform="rotate(-45 12 12)" />
      <path d="M12 7.8 16.2 12" />
    </svg>
  );
}

function dayNumber(dateStr) {
  return Number(dateStr.slice(8));
}

function monthShort(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { month: 'short' });
}

function formatTime12(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  const d = new Date();
  d.setHours(h, m, 0, 0);
  return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}
