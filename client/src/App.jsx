import { useCallback, useEffect, useRef, useState } from 'react';
import { Navigate, NavLink, Route, Routes, useNavigate } from 'react-router-dom';
import { api, ensurePushRegistration, syncServiceWorker } from './api.js';
import { firebaseConfigured, signOut, watchAuth } from './firebase.js';
import { speak, voiceEnabled } from './voice.js';

import Auth from './pages/Auth.jsx';
import Dashboard from './pages/Dashboard.jsx';
import Medicines from './pages/Medicines.jsx';
import MedicineForm from './pages/MedicineForm.jsx';
import Scan from './pages/Scan.jsx';
import History from './pages/History.jsx';
import Analytics from './pages/Analytics.jsx';
import Care from './pages/Care.jsx';
import Admin from './pages/Admin.jsx';
import Settings from './pages/Settings.jsx';
import { PatientContext } from './patient.js';
import { ErrorBox } from './components/Ui.jsx';

const TABS = [
  { to: '/', label: 'Today', icon: '✓' },
  { to: '/medicines', label: 'Medicines', icon: '●' },
  { to: '/history', label: 'History', icon: '↻' },
  { to: '/analytics', label: 'Insights', icon: '▲' },
  { to: '/settings', label: 'Settings', icon: '⚙' },
];

export default function App() {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState(null);
  // When a caregiver opens a patient, every screen reads that patient.
  const [viewing, setViewing] = useState(null);
  const [refreshKey, setRefreshKey] = useState(0);
  // Name/role chosen on the sign-up form, needed for the first API call only.
  const signupHints = useRef(null);
  const navigate = useNavigate();

  const refresh = useCallback(() => setRefreshKey((k) => k + 1), []);

  /* Firebase owns the session; this reacts to it. */
  useEffect(() => {
    if (!firebaseConfigured) {
      setLoading(false);
      return undefined;
    }

    return watchAuth(async (fbUser) => {
      if (!fbUser) {
        setUser(null);
        setViewing(null);
        setLoading(false);
        syncServiceWorker();
        return;
      }
      try {
        // Creates the profile on first sign-in, then returns it.
        const { user } = await api('/auth/me', { signupHints: signupHints.current });
        signupHints.current = null;
        setUser(user);
        setAuthError(null);
        await syncServiceWorker();
        // Rebind this browser's push subscription to whoever just signed in,
        // so reminders work without the user ever visiting Settings.
        ensurePushRegistration();
      } catch (err) {
        setAuthError(err);
        setUser(null);
      } finally {
        setLoading(false);
      }
    });
  }, []);

  useEffect(() => {
    const onSignedOut = () => { setUser(null); setViewing(null); };
    window.addEventListener('medremind:signed-out', onSignedOut);
    return () => window.removeEventListener('medremind:signed-out', onSignedOut);
  }, []);

  /* The service worker relays pushes so the page can speak them and refresh. */
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return undefined;
    const onMessage = (event) => {
      const { type, payload } = event.data ?? {};
      if (type === 'PUSH') {
        if (payload?.speak && voiceEnabled()) speak(payload.speak);
        refresh();
      } else if (type === 'DOSE_LOGGED') {
        refresh();
      } else if (type === 'OPEN_DOSE') {
        navigate('/');
        refresh();
      }
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onMessage);
  }, [navigate, refresh]);

  async function handleSignOut() {
    await signOut().catch(() => {});
    setUser(null);
    setViewing(null);
    navigate('/');
  }

  if (loading) {
    return (
      <div className="splash">
        <div className="splash-mark" aria-hidden="true" />
        <p>Loading MedRemind…</p>
      </div>
    );
  }

  if (!user) {
    return (
      <>
        {authError && (
          <div className="auth-error-banner">
            <ErrorBox error={authError} />
            <button type="button" className="ghost small" onClick={handleSignOut}>Sign out and retry</button>
          </div>
        )}
        <Auth onSignedIn={(hints) => { signupHints.current = hints; }} />
      </>
    );
  }

  const isAdmin = user.role === 'admin';

  return (
    <PatientContext.Provider value={{ user, viewing, setViewing, refreshKey, refresh }}>
      <div className="app">
        {viewing && (
          <div className="viewing-banner">
            <span>
              Viewing <strong>{viewing.name}</strong>
              {!viewing.canEdit && <em> · view only</em>}
            </span>
            <button type="button" onClick={() => { setViewing(null); refresh(); }}>
              Back to my record
            </button>
          </div>
        )}

        <main className="content">
          <Routes>
            <Route path="/" element={<Dashboard />} />
            <Route path="/medicines" element={<Medicines />} />
            <Route path="/medicines/new" element={<MedicineForm />} />
            <Route path="/medicines/:id" element={<MedicineForm />} />
            <Route path="/scan" element={<Scan />} />
            <Route path="/history" element={<History />} />
            <Route path="/analytics" element={<Analytics />} />
            <Route path="/care" element={<Care />} />
            <Route path="/admin" element={isAdmin ? <Admin /> : <Navigate to="/" replace />} />
            <Route path="/settings" element={<Settings onSignOut={handleSignOut} />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </main>

        <nav className="tabbar">
          {TABS.map((tab) => (
            <NavLink
              key={tab.to}
              to={tab.to}
              end={tab.to === '/'}
              className={({ isActive }) => (isActive ? 'tab active' : 'tab')}
            >
              <span className="tab-icon" aria-hidden="true">{tab.icon}</span>
              <span className="tab-label">{tab.label}</span>
            </NavLink>
          ))}
        </nav>
      </div>
    </PatientContext.Provider>
  );
}
