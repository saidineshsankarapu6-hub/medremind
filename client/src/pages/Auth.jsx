import { useState } from 'react';
import {
  firebaseConfigured, friendlyAuthError, resetPassword,
  signInWithEmail, signInWithGoogle, signUpWithEmail,
} from '../firebase.js';
import { Card, ErrorBox } from '../components/Ui.jsx';

const BROWSER_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

/**
 * Firebase owns sign-in. This screen only collects credentials; the profile
 * (name, role, timezone) is created by the API on the first authenticated
 * request, using the hints stashed here.
 */
export default function Auth({ onSignedIn }) {
  const [mode, setMode] = useState('login');
  const [form, setForm] = useState({
    name: '', email: '', password: '', role: 'patient', caregiverEmail: '',
  });
  const [error, setError] = useState(null);
  const [note, setNote] = useState(null);
  const [busy, setBusy] = useState(false);
  const [showPassword, setShowPassword] = useState(false);

  const isRegister = mode === 'register';

  function update(field) {
    return (e) => setForm((f) => ({ ...f, [field]: e.target.value }));
  }

  /** Signup details the API needs on the very first call after sign-in. */
  function stashHints(name) {
    onSignedIn?.({
      name: name || form.name,
      role: form.role,
      timezone: BROWSER_TZ,
      // Only patients name a caregiver; nobody else is being looked after.
      caregiverEmail: isRegister && form.role === 'patient'
        ? form.caregiverEmail.trim()
        : '',
    });
  }

  /**
   * A patient must name someone who will be watching over them.
   *
   * Checked here rather than in the submit handler because Google sign-in does
   * not go through the form at all — the browser's own `required` validation
   * never runs, so a patient could register through that button with no
   * caregiver and never be told. `ownEmail` is passed in because with Google
   * the address is not known until the popup returns.
   */
  function checkCaregiver(ownEmail) {
    if (!isRegister || form.role !== 'patient') return;

    const carer = form.caregiverEmail.trim().toLowerCase();
    if (!carer) {
      throw new Error("Enter your caregiver's email so someone can keep an eye on your doses.");
    }
    /*
     * The two addresses must differ. Naming yourself would satisfy the field
     * while leaving nobody actually watching — the arrangement would look
     * complete and do nothing.
     */
    if (ownEmail && carer === ownEmail.trim().toLowerCase()) {
      throw new Error(
        "Your caregiver's email must be different from your own — it needs to be someone who can check on you.",
      );
    }
  }

  async function submit(e) {
    e.preventDefault();
    setError(null);
    setNote(null);
    setBusy(true);
    try {
      if (isRegister) {
        if (!form.name.trim()) throw new Error('Please enter your name.');

        checkCaregiver(form.email);

        stashHints(form.name);
        await signUpWithEmail(form);
      } else {
        stashHints();
        await signInWithEmail(form);
      }
      // App.jsx picks up the auth state change from here.
    } catch (err) {
      setError(friendlyAuthError(err));
      setBusy(false);
    }
  }

  async function google() {
    setError(null);
    setNote(null);
    try {
      // Before the popup, so the objection arrives while the form is still on
      // screen rather than after an account already exists.
      checkCaregiver(null);
    } catch (err) {
      setError(err.message);
      return;
    }
    setBusy(true);
    try {
      stashHints();
      /*
       * Google reveals the address only after the popup, so a patient naming
       * their own is caught on the server instead — createUser refuses an
       * invitation to the account being created. They are then a patient with
       * no caregiver, which the dashboard prompts them to fix.
       */
      await signInWithGoogle();
    } catch (err) {
      setError(friendlyAuthError(err));
      setBusy(false);
    }
  }

  async function forgot() {
    if (!form.email.trim()) {
      setError('Enter your email address first, then tap "Forgot password".');
      return;
    }
    setError(null);
    setBusy(true);
    try {
      await resetPassword(form.email);
      setNote(`Password reset link sent to ${form.email}. Check your inbox.`);
    } catch (err) {
      setError(friendlyAuthError(err));
    } finally {
      setBusy(false);
    }
  }

  if (!firebaseConfigured) {
    return (
      <div className="auth">
        <div className="auth-head">
          <div className="splash-mark" aria-hidden="true" />
          <h1>MedRemind</h1>
        </div>
        <Card>
          <h3>Firebase is not configured yet</h3>
          <p className="muted">
            Create <code>client/.env</code> with your Firebase web config, then restart
            <code> npm run dev</code>. The README has click-by-click steps.
          </p>
          <pre className="config-sample">{`VITE_FIREBASE_API_KEY=...
VITE_FIREBASE_AUTH_DOMAIN=your-project.firebaseapp.com
VITE_FIREBASE_PROJECT_ID=your-project
VITE_FIREBASE_STORAGE_BUCKET=your-project.appspot.com
VITE_FIREBASE_MESSAGING_SENDER_ID=...
VITE_FIREBASE_APP_ID=...`}</pre>
        </Card>
      </div>
    );
  }

  return (
    <div className="auth">
      <div className="auth-head">
        <div className="splash-mark" aria-hidden="true" />
        <h1>MedRemind</h1>
        <p>Your medicines, on time, every day.</p>
      </div>

      <Card className="auth-card">
        <div className="segmented" role="tablist">
          <button
            type="button" role="tab" aria-selected={!isRegister}
            className={!isRegister ? 'active' : ''}
            onClick={() => { setMode('login'); setError(null); setNote(null); }}
          >
            Sign in
          </button>
          <button
            type="button" role="tab" aria-selected={isRegister}
            className={isRegister ? 'active' : ''}
            onClick={() => { setMode('register'); setError(null); setNote(null); }}
          >
            Create account
          </button>
        </div>

        <ErrorBox error={error} />
        {note && <div className="alert info">{note}</div>}

        <button type="button" className="ghost google" disabled={busy} onClick={google}>
          <GoogleMark />
          Continue with Google
        </button>

        <div className="divider"><span>or</span></div>

        <form onSubmit={submit}>
          {isRegister && (
            <label>
              Full name
              <input value={form.name} onChange={update('name')} required autoComplete="name" placeholder="Asha Patel" />
            </label>
          )}

          <label>
            Email
            <input
              type="email" value={form.email} onChange={update('email')} required
              autoComplete="email" placeholder="you@example.com"
            />
          </label>

          <label>
            Password
            {/*
              * A reveal toggle, because a typo in a masked field is invisible
              * and the usual recovery is to retype the whole thing. Off by
              * default — someone signing in on a shared or public screen
              * should have to ask for it.
              */}
            <span className="field-with-action">
              <input
                type={showPassword ? 'text' : 'password'}
                value={form.password} onChange={update('password')} required
                minLength={isRegister ? 6 : undefined}
                autoComplete={isRegister ? 'new-password' : 'current-password'}
                placeholder={isRegister ? 'At least 6 characters' : ''}
              />
              <button
                type="button"
                className="field-action"
                onClick={() => setShowPassword((v) => !v)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                aria-pressed={showPassword}
                title={showPassword ? 'Hide password' : 'Show password'}
              >
                {showPassword ? <EyeOff /> : <Eye />}
              </button>
            </span>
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

              {form.role === 'patient' && (
                <>
                  <label>
                    Caregiver's email
                    <input
                      type="email" value={form.caregiverEmail} onChange={update('caregiverEmail')}
                      required autoComplete="off" placeholder="family@example.com"
                    />
                  </label>
                  {/* Outside the label: inside it, this inherits the label's
                      weight and reads as a second heading rather than a note. */}
                  <p className="hint">
                    Someone in your family who should see whether you have taken your
                    medicines. They do not need an account yet — they will pick up your
                    record the moment they register as a caregiver.
                  </p>
                </>
              )}

              {form.role === 'caregiver' && (
                <p className="hint">
                  If someone has already named this email as their caregiver, their
                  record will be waiting for you as soon as you finish registering.
                </p>
              )}

              <p className="hint">Reminders use your timezone: {BROWSER_TZ}</p>
            </>
          )}

          <button className="primary" type="submit" disabled={busy}>
            {busy ? 'Please wait…' : isRegister ? 'Create account' : 'Sign in'}
          </button>
        </form>

        {!isRegister && (
          <button type="button" className="linklike" disabled={busy} onClick={forgot}>
            Forgot password?
          </button>
        )}
      </Card>

      <p className="auth-foot">
        <LockMark />
        Your health records are private and encrypted.
      </p>
    </div>
  );
}

function LockMark() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden="true">
      <rect x="4" y="10" width="16" height="11" rx="2.5" />
      <path d="M8 10V7a4 4 0 0 1 8 0v3" />
    </svg>
  );
}

function Eye() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"
      strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

function EyeOff() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"
      strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9.9 5.6A9.9 9.9 0 0 1 12 5.5c6.4 0 10 6.5 10 6.5a17 17 0 0 1-3.2 4M6.3 7.8A16.6 16.6 0 0 0 2 12s3.6 6.5 10 6.5a9.7 9.7 0 0 0 4-.85" />
      <path d="M9.9 9.9a3 3 0 0 0 4.2 4.2M3 3l18 18" />
    </svg>
  );
}

function GoogleMark() {
  return (
    <svg width="17" height="17" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9 3.6l6.7-6.7C35.6 2.6 30.2 0 24 0 14.6 0 6.5 5.4 2.6 13.2l7.8 6.1C12.3 13.2 17.6 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.1 24.6c0-1.6-.1-3.1-.4-4.6H24v9.1h12.4c-.5 2.9-2.2 5.3-4.6 6.9l7.2 5.6c4.2-3.9 6.6-9.6 6.6-17z" />
      <path fill="#FBBC05" d="M10.4 28.7c-.5-1.4-.8-2.9-.8-4.7s.3-3.3.8-4.7l-7.8-6.1C.9 16.5 0 20.1 0 24s.9 7.5 2.6 10.8l7.8-6.1z" />
      <path fill="#34A853" d="M24 48c6.2 0 11.5-2.1 15.3-5.6l-7.2-5.6c-2 1.4-4.6 2.2-8.1 2.2-6.4 0-11.7-3.7-13.6-9.3l-7.8 6.1C6.5 42.6 14.6 48 24 48z" />
    </svg>
  );
}
