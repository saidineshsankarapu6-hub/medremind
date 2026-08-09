export function Loading({ label = 'Loading…' }) {
  return <div className="state"><div className="spinner" aria-hidden="true" />{label}</div>;
}

export function ErrorBox({ error, onRetry }) {
  if (!error) return null;
  return (
    <div className="alert error" role="alert">
      <span>{typeof error === 'string' ? error : error.message}</span>
      {onRetry && <button type="button" onClick={onRetry}>Try again</button>}
    </div>
  );
}

export function Empty({ title, hint, action }) {
  return (
    <div className="state empty">
      <h3>{title}</h3>
      {hint && <p>{hint}</p>}
      {action}
    </div>
  );
}

export function Card({ children, className = '' }) {
  return <section className={`card ${className}`.trim()}>{children}</section>;
}

const STATUS_LABEL = {
  taken: 'Taken',
  skipped: 'Skipped',
  missed: 'Missed',
  pending: 'Due',
  upcoming: 'Upcoming',
};

export function StatusPill({ status }) {
  return <span className={`pill ${status}`}>{STATUS_LABEL[status] ?? status}</span>;
}

/** "08:00" -> "8:00 AM", using the viewer's locale. */
export function formatTime(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  const d = new Date();
  d.setHours(h, m, 0, 0);
  return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

/** "2026-08-02" -> "Sun, 2 Aug", or "Today"/"Yesterday". */
export function formatDate(dateStr, todayStr) {
  if (dateStr === todayStr) return 'Today';
  const [y, m, d] = dateStr.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  if (todayStr) {
    const [ty, tm, td] = todayStr.split('-').map(Number);
    const diff = Math.round((new Date(ty, tm - 1, td) - date) / 86400000);
    if (diff === 1) return 'Yesterday';
  }
  return date.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
}

/**
 * Whole days between two YYYY-MM-DD dates.
 *
 * Counted through UTC so that a daylight-saving change inside the range cannot
 * turn a two-day gap into 1.96 days and round it to the wrong number — the
 * dates are calendar days in the patient's own timezone, not instants.
 */
export function daysUntil(from, to) {
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86400000);
}

/** "in 2 days" / "tomorrow" / "today", for a date that is not in the past. */
export function relativeDay(days) {
  if (days <= 0) return 'today';
  if (days === 1) return 'tomorrow';
  if (days < 7) return `in ${days} days`;
  if (days < 14) return 'next week';
  return `in ${Math.round(days / 7)} weeks`;
}
