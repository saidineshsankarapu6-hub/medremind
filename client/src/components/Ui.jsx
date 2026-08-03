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
