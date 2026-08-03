import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { usePatient } from '../patient.js';
import { Card, Empty, ErrorBox, Loading } from '../components/Ui.jsx';

const RANGES = [
  { label: '7 days', days: 7 },
  { label: '30 days', days: 30 },
  { label: '90 days', days: 90 },
];

// Palette validated with the dataviz validator in both modes (all-pairs):
// worst CVD ΔE 9.2 light / 9.4 dark, normal-vision 24.0 / 20.9.
// Aqua sits at 2.82:1 on the light surface, so segments carry direct labels
// and a table view — never colour alone.
const STATES = [
  { key: 'taken', label: 'Taken' },
  { key: 'skipped', label: 'Skipped' },
  { key: 'missed', label: 'Missed' },
];

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export default function Analytics() {
  const { patientId, refreshKey } = usePatient();
  const [days, setDays] = useState(30);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [showTable, setShowTable] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    setData(null);
    try {
      setData(await api(`/doses/analytics?days=${days}`, { patientId }));
    } catch (err) {
      setError(err);
    }
  }, [days, patientId]);

  useEffect(() => { load(); }, [load, refreshKey]);

  if (error) return <ErrorBox error={error} onRetry={load} />;
  if (!data) return <Loading label="Crunching your numbers…" />;

  const hasData = data.settledDoses > 0;

  return (
    <div className="viz-root">
      <header className="page-head">
        <h1>Insights</h1>
        <div className="segmented small">
          {RANGES.map((r) => (
            <button key={r.days} type="button" className={days === r.days ? 'active' : ''} onClick={() => setDays(r.days)}>
              {r.label}
            </button>
          ))}
        </div>
      </header>

      {!hasData ? (
        <Empty
          title="Not enough history yet"
          hint="Once you have marked a few doses, your adherence trends will appear here."
        />
      ) : (
        <>
          <div className="stat-grid">
            <StatTile
              value={`${data.adherenceRate}%`}
              label="Doses taken on time"
              sub={`${data.counts.taken} of ${data.settledDoses} scheduled`}
              hero
            />
            <StatTile value={data.currentStreak} label="Day streak" sub="Perfect days in a row" />
            <StatTile value={data.bestStreak} label="Best streak" sub="Your record" />
            <StatTile value={data.counts.missed} label="Missed" sub={`In the last ${days} days`} />
          </div>

          <Card>
            <div className="chart-head">
              <div>
                <h3>Daily record</h3>
                <p className="muted">Each bar is one day, split by what happened to each dose.</p>
              </div>
              <button type="button" className="ghost small" onClick={() => setShowTable((s) => !s)}>
                {showTable ? 'Show chart' : 'Show table'}
              </button>
            </div>

            <Legend />

            {showTable ? <DailyTable byDay={data.byDay} /> : <DailyChart byDay={data.byDay} />}
          </Card>

          <Card>
            <h3>By medicine</h3>
            <p className="muted">Lowest adherence first — this is where to focus.</p>
            <ul className="hbar-list">
              {data.byMedicine.map((m) => (
                <li key={m.medicineId}>
                  <div className="hbar-label">
                    <span>{m.medicineName}</span>
                    <strong>{m.adherenceRate}%</strong>
                  </div>
                  <div className="hbar-track">
                    <div
                      className="hbar-fill"
                      style={{ width: `${Math.max(m.adherenceRate, 1.5)}%` }}
                      title={`${m.medicineName}: ${m.taken} taken, ${m.skipped} skipped, ${m.missed} missed`}
                    />
                  </div>
                  <p className="muted hbar-sub">
                    {m.taken} taken · {m.skipped} skipped · {m.missed} missed
                  </p>
                </li>
              ))}
            </ul>
          </Card>

          <Card>
            <h3>By day of week</h3>
            <p className="muted">Weekdays where doses slip most often.</p>
            <ul className="weekday-chart">
              {data.byWeekday.map((w) => (
                <li key={w.weekday}>
                  <div className="weekday-track" title={`${WEEKDAYS[w.weekday]}: ${w.rate ?? 0}% of ${w.settled} doses taken`}>
                    <div className="weekday-fill" style={{ height: `${w.rate ?? 0}%` }} />
                  </div>
                  <span className="weekday-value">{w.settled ? `${Math.round(w.rate)}%` : '–'}</span>
                  <span className="weekday-name">{WEEKDAYS[w.weekday][0]}</span>
                </li>
              ))}
            </ul>
          </Card>

          <p className="hint">
            A dose counts as missed {data.graceMinutes} minutes after its scheduled time
            if it has not been marked taken or skipped.
          </p>
        </>
      )}
    </div>
  );
}

function StatTile({ value, label, sub, hero }) {
  return (
    <div className={hero ? 'stat-tile hero' : 'stat-tile'}>
      <span className="stat-value">{value}</span>
      <span className="stat-label">{label}</span>
      {sub && <span className="stat-sub">{sub}</span>}
    </div>
  );
}

function Legend() {
  return (
    <ul className="legend">
      {STATES.map((s) => (
        <li key={s.key}>
          <span className={`swatch ${s.key}`} aria-hidden="true" />
          {s.label}
        </li>
      ))}
    </ul>
  );
}

/**
 * Stacked columns, one per day. Segments are separated by a 2px surface gap so
 * adjacent fills stay distinguishable without relying on hue alone.
 */
function DailyChart({ byDay }) {
  const max = Math.max(...byDay.map((d) => d.total), 1);
  // Label roughly every 8th column so ticks never collide on a phone. The
  // final column is only labelled when it is far enough from the last step.
  const tickStep = Math.ceil(byDay.length / 8);
  const lastIndex = byDay.length - 1;
  const labelLast = lastIndex % tickStep >= Math.ceil(tickStep / 2);

  return (
    <div className="daily-chart" role="img" aria-label="Daily medication record. Use the table view for exact numbers.">
      {byDay.map((day, i) => {
        const showTick = i === lastIndex ? labelLast : i % tickStep === 0;
        return (
          <div key={day.date} className="daily-col" title={tooltip(day)}>
            <div className="daily-stack">
              {day.total === 0 ? (
                <div className="daily-seg none" />
              ) : (
                STATES.map((s) => (
                  day[s.key] > 0 && (
                    <div
                      key={s.key}
                      className={`daily-seg ${s.key}`}
                      style={{ height: `${(day[s.key] / max) * 100}%` }}
                    />
                  )
                ))
              )}
            </div>
            <span className="daily-tick">{showTick ? shortTick(day.date) : ' '}</span>
          </div>
        );
      })}
    </div>
  );
}

/** "2026-08-02" -> "2 Aug", short enough not to collide. */
function shortTick(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

function DailyTable({ byDay }) {
  const rows = byDay.filter((d) => d.total > 0).reverse();
  if (rows.length === 0) return <p className="muted">No doses recorded in this period.</p>;
  return (
    <div className="table-scroll">
      <table className="data-table">
        <thead>
          <tr><th>Date</th><th>Taken</th><th>Skipped</th><th>Missed</th><th>Rate</th></tr>
        </thead>
        <tbody>
          {rows.map((d) => (
            <tr key={d.date}>
              <td>{d.date}</td>
              <td>{d.taken}</td>
              <td>{d.skipped}</td>
              <td>{d.missed}</td>
              <td>{d.total ? `${Math.round((d.taken / d.total) * 100)}%` : '–'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function tooltip(day) {
  if (day.total === 0) return `${day.date}: nothing scheduled`;
  return `${day.date}: ${day.taken} taken, ${day.skipped} skipped, ${day.missed} missed`;
}
