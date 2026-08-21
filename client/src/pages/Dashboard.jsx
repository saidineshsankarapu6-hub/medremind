import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, enablePush } from '../api.js';
import { usePatient } from '../patient.js';
import { doseSentence, speak, voiceEnabled } from '../voice.js';
import { Empty, ErrorBox, Loading, formatTime, formatDate, daysUntil, relativeDay } from '../components/Ui.jsx';
import { readCache, writeCache } from '../cache.js';
import { PillImage } from '../components/Pill.jsx';

/*
 * The day as a timeline rather than a list.
 *
 * A list of doses tells you what exists; a timeline tells you where you are in
 * the day — what has passed, what is happening now, what is still ahead. That
 * is the question someone actually opens this app to answer, and the shape
 * carries it without anyone having to read a word.
 */
export default function Dashboard() {
  const {
    user, patientId, canEdit, displayName, viewing, refreshKey, refresh, needsCaregiver,
    remindersOff, setRemindersOff,
  } = usePatient();
  const cacheOwner = patientId ?? user.id;
  /*
   * Render last time's doses immediately and correct them when the fresh copy
   * lands. Waiting for the network first meant a spinner on every visit, even
   * though the app already knew what to draw.
   */
  const [data, setData] = useState(() => readCache(cacheOwner, 'today'));
  const [error, setError] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [justLogged, setJustLogged] = useState(null);
  const [tick, setTick] = useState(0);
  const spokenRef = useRef(new Set());

  const load = useCallback(async () => {
    setError(null);
    try {
      const fresh = await api('/doses/today', { patientId });
      setData(fresh);
      writeCache(cacheOwner, 'today', fresh);
    } catch (err) {
      // A cached day is better than an error page; only complain if there is
      // nothing at all to show.
      setError(err);
    }
  }, [patientId, cacheOwner]);

  useEffect(() => { load(); }, [load, refreshKey]);

  // Refresh from the server occasionally, but re-render every 30s so the
  // countdown stays honest without hammering the API.
  useEffect(() => {
    const slow = setInterval(load, 120_000);
    const fast = setInterval(() => setTick((t) => t + 1), 30_000);
    return () => { clearInterval(slow); clearInterval(fast); };
  }, [load]);

  // Speak a dose the moment it becomes due, once per dose per session.
  useEffect(() => {
    if (!data || viewing || !voiceEnabled()) return;
    const nowMinutes = timeToMinutes(data.serverTime);
    for (const dose of data.doses) {
      const key = `${dose.scheduleId}-${data.date}`;
      if (dose.status !== 'pending' || timeToMinutes(dose.time) > nowMinutes) continue;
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
        method: 'POST', patientId,
        body: { scheduleId: dose.scheduleId, status, date: data.date },
      });
      if (status === 'taken') {
        setJustLogged(dose.scheduleId);
        setTimeout(() => setJustLogged(null), 1200);
      }
      setData((d) => {
        const next = { ...d, doses: res.doses, summary: res.summary ?? d.summary };
        writeCache(cacheOwner, 'today', next);
        return next;
      });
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
      setData((d) => {
        const next = { ...d, doses: res.doses, summary: res.summary ?? d.summary };
        writeCache(cacheOwner, 'today', next);
        return next;
      });
      refresh();
    } catch (err) {
      setError(err);
    } finally {
      setBusyId(null);
    }
  }

  if (error && !data) return <ErrorBox error={error} onRetry={load} />;
  if (!data) return <Loading label="Loading today…" />;

  const { doses, summary, nextDose, lowStock, nextAppointment } = data;
  const progress = summary.total ? Math.round((summary.taken / summary.total) * 100) : 0;
  const nowMinutes = timeToMinutes(data.serverTime);
  const allDone = summary.total > 0 && summary.taken + summary.skipped === summary.total;

  return (
    <>
      <header className="hero">
        <div className="hero-text">
          <p className="hero-date">{longDate(data.date)}</p>
          <h1>{greeting()}, {displayName.split(' ')[0]}</h1>
        </div>
        <ProgressRing pct={progress} label={`${summary.taken}/${summary.total}`} />
      </header>

      <ErrorBox error={error} />

      {/*
        * Two columns on a desktop, one on a phone. The summary sits beside the
        * timeline on a wide screen rather than above it, so the first dose is
        * visible without scrolling; CSS decides, so there is no second layout
        * to keep in step.
        */}
      <div className="dash-grid">
        <div className="dash-side">
          <NextUp
            next={nextDose}
            nowMinutes={nowMinutes}
            allDone={allDone}
            total={summary.total}
            missed={summary.missed}
            watching={viewing ? displayName.split(' ')[0] : null}
            tick={tick}
          />

          {/*
            * Reminders that cannot be delivered.
            *
            * This is the worst failure the app has: everything looks normal,
            * the doses are listed, and nothing will ever arrive. It happens
            * quietly — permission was never granted, or signing in as another
            * account on this browser took the registration with it — so the
            * only way anybody finds out is being told.
            */}
          {remindersOff && !viewing && (
            <div className="alert warn">
              <strong>Reminders are off on this device.</strong>{' '}
              Your doses are listed here, but nothing will be sent to you.{' '}
              <button
                type="button" className="linkish"
                onClick={async () => {
                  try {
                    await enablePush();
                    setRemindersOff(false);
                  } catch (err) {
                    setError(err);
                  }
                }}
              >
                Turn reminders on
              </button>
            </div>
          )}

          {/*
            * A patient nobody is watching. Naming a caregiver is required on
            * the registration form, but Google sign-in skips the form and
            * older accounts were never asked — and those people have no way of
            * knowing the arrangement they assume exists does not.
            */}
          {needsCaregiver && !viewing && (
            <div className="alert warn">
              <strong>Nobody is keeping an eye on your medicines.</strong>{' '}
              Add a family member and they will see whether you have taken your
              doses — they do not need an account yet.{' '}
              <Link to="/care">Add a caregiver</Link>
            </div>
          )}

          {nextAppointment && (
            <NextAppointment appointment={nextAppointment} today={data.date} />
          )}

          {lowStock.length > 0 && (
            <div className="alert warn">
              <strong>Running low.</strong>{' '}
              {lowStock.map((m) => `${m.name} (${m.stockCount} left)`).join(', ')}.{' '}
              <Link to="/medicines">Record a refill</Link>
            </div>
          )}
        </div>

        <div className="dash-main">
      {doses.length === 0 ? (
        <Empty
          title="Nothing scheduled today"
          hint={canEdit ? 'Add a medicine and MedRemind will remind you at the right time.' : undefined}
          action={canEdit && <Link className="primary button" to="/medicines/new">Add a medicine</Link>}
        />
      ) : (
        <ol className="timeline">
          {doses.map((dose) => (
            <li
              key={dose.scheduleId}
              className={[
                'tl-item', dose.status,
                justLogged === dose.scheduleId ? 'flash' : '',
                dose.status === 'pending' && timeToMinutes(dose.time) <= nowMinutes ? 'now' : '',
              ].filter(Boolean).join(' ')}
            >
              <div className="tl-rail" aria-hidden="true">
                <span className="tl-node">{dose.status === 'taken' && <TickIcon />}</span>
              </div>

              <div className="tl-body">
                <div className="tl-head">
                  <span className="tl-time">{formatTime(dose.time)}</span>
                  <StatusChip status={dose.status} />
                </div>

                {/*
                  * The picture sits beside the name, not below it. Somebody
                  * who cannot read "Metformin" needs the two together to
                  * connect them, and at the moment a dose is due it is the
                  * picture they will match against the strip in their hand.
                  */}
                <div className="tl-titles">
                  <PillImage medicine={dose} size={52} showCaption />
                  <div className="tl-titles-text">
                    <h3 className="tl-name">{dose.medicineName}</h3>
                    <p className="tl-detail">
                      {[dose.dosage, dose.quantity > 1 ? `${dose.quantity} units` : null, dose.instructions]
                        .filter(Boolean).join(' · ') || 'No extra details'}
                    </p>
                  </div>
                </div>

                {/*
                  * Answering "Taken" is the patient's alone, even for a
                  * caregiver who may otherwise manage this record. Whether a
                  * tablet was swallowed is a statement about what happened,
                  * and the missed-dose alert is computed from these answers —
                  * a caregiver guessing from across town would produce a
                  * history that reads as fact and is nothing of the sort.
                  */}
                {viewing ? (
                  <p className="hint tl-readonly">
                    Only {displayName.split(' ')[0]} can mark this taken.
                  </p>
                ) : (
                  <div className="tl-actions">
                    {dose.isLogged ? (
                      <button type="button" className="ghost small" disabled={busyId === dose.scheduleId}
                        onClick={() => undo(dose)}>
                        Undo
                      </button>
                    ) : (
                      <>
                        <button type="button" className="primary small" disabled={busyId === dose.scheduleId}
                          onClick={() => log(dose, 'taken')}>
                          <TickIcon /> Taken
                        </button>
                        <button type="button" className="ghost small" disabled={busyId === dose.scheduleId}
                          onClick={() => log(dose, 'skipped')}>
                          Not now
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            </li>
          ))}
        </ol>
      )}
        </div>
      </div>
    </>
  );
}

/** The day's progress, as a ring that fills. */
function ProgressRing({ pct, label }) {
  const r = 26;
  const c = 2 * Math.PI * r;
  return (
    <div className="ring2" role="img" aria-label={`${pct}% of today's doses taken`}>
      <svg viewBox="0 0 64 64" width="64" height="64">
        <circle cx="32" cy="32" r={r} className="ring2-track" />
        <circle
          cx="32" cy="32" r={r} className="ring2-fill"
          strokeDasharray={c} strokeDashoffset={c - (c * pct) / 100}
        />
      </svg>
      <span className="ring2-label">{label}</span>
    </div>
  );
}

/**
 * The next doctor's visit, kept deliberately small.
 *
 * It sits under the dose card because an appointment days away must not
 * outrank a tablet due in ten minutes — but it is the thing people most often
 * forget, so it earns a permanent line rather than living one tap away.
 */
function NextAppointment({ appointment, today }) {
  const days = daysUntil(today, appointment.date);
  const when = relativeDay(days);
  const soon = days <= 2;

  return (
    <Link className="next-appt" to="/appointments">
      <span className="next-appt-icon"><StethoscopeIcon /></span>
      <div>
        <strong>
          {appointment.doctorName}
          {soon ? ` — ${when}` : ''}
        </strong>
        <p className="muted">
          {[
            formatDate(appointment.date, today)
              + (appointment.time ? ` at ${formatTime(appointment.time)}` : ''),
            // Already said in the heading when it is imminent.
            soon ? null : when,
            appointment.specialty,
          ].filter(Boolean).join(' · ')}
        </p>
      </div>
    </Link>
  );
}

function StethoscopeIcon() {
  return (
    <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor"
      strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6 3v6a4 4 0 0 0 8 0V3" />
      <path d="M4.5 3h3M12.5 3h3" />
      <path d="M10 13v2a5 5 0 0 0 5 5 4 4 0 0 0 4-4v-1.5" />
      <circle cx="19" cy="12" r="2.2" />
    </svg>
  );
}

/**
 * The single most useful line on the screen: what happens next, and when.
 * Everything else on this page is history or detail.
 */
function NextUp({ next, nowMinutes, allDone, total, missed, watching }) {
  if (total === 0) return null;

  if (allDone) {
    return (
      <div className="nextup done">
        <span className="nextup-icon"><TickIcon /></span>
        <div>
          <strong>All done for today</strong>
          <p className="muted">Every dose has been accounted for.</p>
        </div>
      </div>
    );
  }

  if (!next) {
    return (
      <div className={missed > 0 ? 'nextup overdue' : 'nextup'}>
        <span className="nextup-icon"><ClockIcon /></span>
        <div>
          <strong>{missed > 0 ? `${missed} dose${missed > 1 ? 's' : ''} still waiting` : 'Nothing else today'}</strong>
          {/*
            * Written to whoever is reading it. A caregiver told to "mark them
            * taken once you have" is being addressed as the patient, and asked
            * to do the one thing this screen will not let them do.
            */}
          <p className="muted">
            {missed > 0
              ? (watching
                ? `${watching} has not answered these yet.`
                : 'Mark them taken once you have.')
              : (watching ? `Nothing more for ${watching} today.` : 'Your next dose is tomorrow.')}
          </p>
        </div>
      </div>
    );
  }

  const mins = timeToMinutes(next.time) - nowMinutes;
  return (
    <div className="nextup">
      <span className="nextup-icon"><ClockIcon /></span>
      <div>
        <strong>{next.medicineName} {relative(mins)}</strong>
        <p className="muted">
          {formatTime(next.time)}
          {next.dosage ? ` · ${next.dosage}` : ''}
          {next.instructions ? ` · ${next.instructions}` : ''}
        </p>
      </div>
    </div>
  );
}

function StatusChip({ status }) {
  const label = {
    taken: 'Taken', skipped: 'Not now', missed: 'Overdue',
    pending: 'Due', upcoming: 'Later',
  }[status] ?? status;
  return <span className={`chip-status ${status}`}>{label}</span>;
}

function TickIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor"
      strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 12.5 9.5 18 20 6.5" />
    </svg>
  );
}

function ClockIcon() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor"
      strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5.2l3.2 2" />
    </svg>
  );
}

/** "in 25 minutes", "in 2 hours" — friendlier than a bare clock time. */
function relative(mins) {
  if (mins <= 0) return 'is due now';
  if (mins < 60) return `in ${mins} minute${mins === 1 ? '' : 's'}`;
  const h = Math.round(mins / 60);
  return `in ${h} hour${h === 1 ? '' : 's'}`;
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
