import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { usePatient } from '../patient.js';
import { Card, Empty, ErrorBox, Loading, StatusPill, formatDate, formatTime } from '../components/Ui.jsx';

const RANGES = [
  { label: '7 days', days: 7 },
  { label: '30 days', days: 30 },
  { label: '90 days', days: 90 },
];

export default function History() {
  const { patientId, refreshKey } = usePatient();
  const [days, setDays] = useState(30);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    setError(null);
    setData(null);
    try {
      const to = new Date();
      const from = new Date(to);
      from.setDate(from.getDate() - (days - 1));
      setData(await api(`/doses/history?from=${iso(from)}&to=${iso(to)}`, { patientId }));
    } catch (err) {
      setError(err);
    }
  }, [days, patientId]);

  useEffect(() => { load(); }, [load, refreshKey]);

  return (
    <>
      <header className="page-head">
        <h1>History</h1>
        <div className="segmented small">
          {RANGES.map((r) => (
            <button key={r.days} type="button" className={days === r.days ? 'active' : ''} onClick={() => setDays(r.days)}>
              {r.label}
            </button>
          ))}
        </div>
      </header>

      <ErrorBox error={error} onRetry={load} />

      {!data && !error && <Loading label="Loading history…" />}

      {data && data.days.length === 0 && (
        <Empty title="Nothing recorded yet" hint="Doses you mark as taken or skipped will show up here." />
      )}

      {data?.days.map((day) => {
        const taken = day.doses.filter((d) => d.status === 'taken').length;
        const settled = day.doses.filter((d) => ['taken', 'skipped', 'missed'].includes(d.status)).length;
        return (
          <Card key={day.date} className="history-day">
            <div className="history-head">
              <h3>{formatDate(day.date, data.to)}</h3>
              <span className="muted">{settled ? `${taken}/${settled} taken` : 'Scheduled'}</span>
            </div>
            <ul className="history-list">
              {day.doses.map((d) => (
                <li key={d.scheduleId} className={d.status}>
                  <span className="history-time">{formatTime(d.time)}</span>
                  <span className="history-name">
                    {d.medicineName}
                    {d.dosage && <span className="muted"> · {d.dosage}</span>}
                  </span>
                  <StatusPill status={d.status} />
                </li>
              ))}
            </ul>
          </Card>
        );
      })}
    </>
  );
}

function iso(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
