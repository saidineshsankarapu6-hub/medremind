import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { usePatient } from '../patient.js';
import { Card, Empty, ErrorBox, Loading } from '../components/Ui.jsx';

const ROLES = ['patient', 'caregiver', 'doctor', 'admin'];

export default function Admin() {
  const { user } = usePatient();
  const [tab, setTab] = useState('users');
  const [data, setData] = useState(null);
  const [overview, setOverview] = useState(null);
  const [error, setError] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [query, setQuery] = useState('');

  const load = useCallback(async () => {
    setError(null);
    try {
      const [u, o] = await Promise.all([api('/admin/users'), api('/admin/overview')]);
      setData(u);
      setOverview(o);
    } catch (err) {
      setError(err);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  async function changeRole(target, role) {
    setBusyId(target.id);
    setError(null);
    try {
      await api(`/admin/users/${target.id}/role`, { method: 'PATCH', body: { role } });
      await load();
    } catch (err) {
      setError(err);
    } finally {
      setBusyId(null);
    }
  }

  async function toggleActive(target) {
    const disabling = !target.disabled;
    if (disabling && !confirm(`Deactivate ${target.name}? They will be signed out and unable to log in.`)) return;

    setBusyId(target.id);
    setError(null);
    try {
      await api(`/admin/users/${target.id}/status`, { method: 'PATCH', body: { disabled: disabling } });
      await load();
    } catch (err) {
      setError(err);
    } finally {
      setBusyId(null);
    }
  }

  if (error && !data) return <ErrorBox error={error} onRetry={load} />;
  if (!data) return <Loading label="Loading administration…" />;

  const term = query.trim().toLowerCase();
  const users = term
    ? data.users.filter((u) => u.name.toLowerCase().includes(term) || u.email.toLowerCase().includes(term))
    : data.users;

  return (
    <>
      <header className="page-head">
        <div>
          <h1>Administration</h1>
          <p className="muted">Signed in as {user.email}</p>
        </div>
        <div className="segmented small">
          <button type="button" className={tab === 'users' ? 'active' : ''} onClick={() => setTab('users')}>
            Users
          </button>
          <button type="button" className={tab === 'overview' ? 'active' : ''} onClick={() => setTab('overview')}>
            Adherence
          </button>
        </div>
      </header>

      <ErrorBox error={error} />

      <div className="stat-grid">
        <StatTile value={data.stats.total} label="Accounts" />
        <StatTile value={data.stats.active} label="Active" />
        <StatTile value={data.stats.byRole.patient ?? 0} label="Patients" />
        <StatTile value={overview?.totals.missedToday ?? 0} label="Missed today" />
      </div>

      {tab === 'users' ? (
        <>
          <Card>
            <label>
              Find someone
              <input
                value={query} onChange={(e) => setQuery(e.target.value)}
                placeholder="Search by name or email" type="search"
              />
            </label>
          </Card>

          {users.length === 0 ? (
            <Empty title="No matching accounts" hint="Try a different search term." />
          ) : users.map((u) => (
            <Card key={u.id} className={u.disabled ? 'admin-user disabled' : 'admin-user'}>
              <div className="admin-user-head">
                <div>
                  <h3>
                    {u.name}
                    {u.id === user.id && <span className="pill">you</span>}
                    {u.disabled && <span className="pill missed">deactivated</span>}
                  </h3>
                  <p className="muted">{u.email}</p>
                </div>
              </div>
              <div className="admin-user-actions">
                <label className="inline-select">
                  Role
                  <select
                    value={u.role}
                    disabled={busyId === u.id}
                    onChange={(e) => changeRole(u, e.target.value)}
                  >
                    {ROLES.map((r) => <option key={r} value={r}>{r}</option>)}
                  </select>
                </label>
                <button
                  type="button"
                  className={u.disabled ? 'ghost small' : 'ghost small danger'}
                  disabled={busyId === u.id || u.id === user.id}
                  onClick={() => toggleActive(u)}
                >
                  {u.disabled ? 'Reactivate' : 'Deactivate'}
                </button>
              </div>
            </Card>
          ))}
        </>
      ) : (
        <Card>
          <h3>Today across all patients</h3>
          <p className="muted">Lowest adherence first — these are the people to check on.</p>

          {!overview || overview.patients.length === 0 ? (
            <p className="muted">No patient accounts yet.</p>
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr><th>Patient</th><th>Taken</th><th>Missed</th><th>Due</th><th>Rate</th></tr>
                </thead>
                <tbody>
                  {overview.patients.map((p) => (
                    <tr key={p.id}>
                      <td>{p.name}</td>
                      <td>{p.taken}/{p.total}</td>
                      <td className={p.missed > 0 ? 'warn' : ''}>{p.missed}</td>
                      <td>{p.pending}</td>
                      <td>{p.rate === null ? '–' : `${p.rate}%`}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      <p className="hint">
        Deactivating an account signs the person out everywhere and blocks future sign-ins.
        Their records are kept, so reactivating restores everything.
      </p>
    </>
  );
}

function StatTile({ value, label }) {
  return (
    <div className="stat-tile">
      <span className="stat-value">{value}</span>
      <span className="stat-label">{label}</span>
    </div>
  );
}
