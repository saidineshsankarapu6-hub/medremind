import { useState } from 'react';
import { api } from '../api.js';
import { ErrorBox } from '../components/Ui.jsx';

const BROWSER_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

export default function Auth({ onAuthed }) {
  const [mode, setMode] = useState('login');
  const [form, setForm] = useState({ name: '', email: '', password: '', role: 'patient' });
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  const isRegister = mode === 'register';

  function update(field) {
    return (e) => setForm((f) => ({ ...f, [field]: e.target.value }));
  }

  async function submit(e) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const body = isRegister
        ? { ...form, timezone: BROWSER_TZ }
        : { email: form.email, password: form.password };
      const { token, user } = await api(isRegister ? '/auth/register' : '/auth/login', {
        method: 'POST',
        body,
      });
      onAuthed(token, user);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth">
      <div className="auth-head">
        <div className="splash-mark" aria-hidden="true" />
        <h1>MedRemind</h1>
        <p>Never miss a dose.</p>
      </div>

      <form className="card auth-card" onSubmit={submit}>
        <div className="segmented" role="tablist">
          <button
            type="button" role="tab" aria-selected={!isRegister}
            className={!isRegister ? 'active' : ''}
            onClick={() => { setMode('login'); setError(null); }}
          >
            Sign in
          </button>
          <button
            type="button" role="tab" aria-selected={isRegister}
            className={isRegister ? 'active' : ''}
            onClick={() => { setMode('register'); setError(null); }}
          >
            Create account
          </button>
        </div>

        <ErrorBox error={error} />

        {isRegister && (
          <label>
            Full name
            <input value={form.name} onChange={update('name')} required autoComplete="name" placeholder="Asha Patel" />
          </label>
        )}

        <label>
          Email
          <input type="email" value={form.email} onChange={update('email')} required autoComplete="email" placeholder="you@example.com" />
        </label>

        <label>
          Password
          <input
            type="password" value={form.password} onChange={update('password')} required
            minLength={isRegister ? 8 : undefined}
            autoComplete={isRegister ? 'new-password' : 'current-password'}
            placeholder={isRegister ? 'At least 8 characters' : ''}
          />
        </label>

        {isRegister && (
          <>
            <label>
              I am a
              <select value={form.role} onChange={update('role')}>
                <option value="patient">Patient — I take the medicines</option>
                <option value="caregiver">Caregiver — I look after someone</option>
                <option value="doctor">Doctor — I review patients</option>
              </select>
            </label>
            <p className="hint">Reminders use your timezone: {BROWSER_TZ}</p>
          </>
        )}

        <button className="primary" type="submit" disabled={busy}>
          {busy ? 'Please wait…' : isRegister ? 'Create account' : 'Sign in'}
        </button>
      </form>
    </div>
  );
}
