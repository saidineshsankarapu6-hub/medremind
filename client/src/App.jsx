import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { Navigate, NavLink, Route, Routes, useNavigate } from 'react-router-dom';
import { api, ensurePushRegistration, syncServiceWorker } from './api.js';
import { firebaseConfigured, signOut, watchAuth } from './firebase.js';
import { speak, voiceEnabled } from './voice.js';

import Auth from './pages/Auth.jsx';
import Dashboard from './pages/Dashboard.jsx';
import Onboarding, { needsPermissionSetup } from './pages/Onboarding.jsx';

/*
 * Only the first screen someone sees is in the initial bundle.
 *
 * Sign-in, permissions and today's doses are what every launch needs; the
 * charts, history, admin console and prescription scanner are not, and
 * shipping them upfront made everyone wait for code most sessions never run.
 * They load on first visit and are cached from then on.
 */
const Appointments = lazy(() => import('./pages/Appointments.jsx'));
const Medicines = lazy(() => import('./pages/Medicines.jsx'));
const MedicineForm = lazy(() => import('./pages/MedicineForm.jsx'));
const Scan = lazy(() => import('./pages/Scan.jsx'));
const History = lazy(() => import('./pages/History.jsx'));
const Analytics = lazy(() => import('./pages/Analytics.jsx'));
const Care = lazy(() => import('./pages/Care.jsx'));
const Admin = lazy(() => import('./pages/Admin.jsx'));
const Settings = lazy(() => import('./pages/Settings.jsx'));
import { PatientContext } from './patient.js';
import { clearCache, readLastUser, readViewing, writeCache, writeLastUser, writeViewing } from './cache.js';
import { ErrorBox, Loading } from './components/Ui.jsx';

/*
 * Line icons drawn inline rather than pulled from an icon font: five glyphs
 * is not worth a dependency, and this way they inherit currentColor so the
 * active-tab tint works without a second set of assets.
 */
const stroke = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round' };

const Icon = {
  today: () => (
    <svg viewBox="0 0 24 24" width="21" height="21" {...stroke}>
      <rect x="3" y="5" width="18" height="16" rx="3" />
      <path d="M8 3v4M16 3v4M3 10h18M9.5 15.5l1.8 1.8 3.4-3.6" />
    </svg>
  ),
  // Two people, one behind the other: the person you look after, and you.
  care: () => (
    <svg viewBox="0 0 24 24" width="21" height="21" {...stroke}>
      <circle cx="9" cy="8" r="3.4" />
      <path d="M3 20c0-3.2 2.7-5.2 6-5.2s6 2 6 5.2" />
      <path d="M16 5.6a3.4 3.4 0 0 1 0 6.6M17.5 15.2c2 .7 3.5 2.4 3.5 4.8" />
    </svg>
  ),
  medicines: () => (
    <svg viewBox="0 0 24 24" width="21" height="21" {...stroke}>
      <rect x="2.5" y="8.5" width="19" height="10" rx="5" transform="rotate(-45 12 12)" />
      <path d="M12 7.8 16.2 12" />
    </svg>
  ),
  history: () => (
    <svg viewBox="0 0 24 24" width="21" height="21" {...stroke}>
      <path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1" />
      <path d="M3 4v4.5h4.5M12 7.5V12l3 1.8" />
    </svg>
  ),
  insights: () => (
    <svg viewBox="0 0 24 24" width="21" height="21" {...stroke}>
      <path d="M4 20V10M10 20V5M16 20v-7M22 20H2" />
    </svg>
  ),
  appointments: () => (
    <svg viewBox="0 0 24 24" width="21" height="21" {...stroke}>
      <path d="M5 3v5.5a4.5 4.5 0 0 0 9 0V3" />
      <path d="M3.5 3h3M12.5 3h3" />
      <path d="M9.5 13v2.5a4.5 4.5 0 0 0 9 0V14" />
      <circle cx="18.5" cy="12" r="2" />
    </svg>
  ),
  settings: () => (
    <svg viewBox="0 0 24 24" width="21" height="21" {...stroke}>
      <circle cx="12" cy="12" r="3.2" />
      <path d="M19.4 14.5a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-2.7 1.1v.3a2 2 0 1 1-4 0v-.2a1.6 1.6 0 0 0-2.8-1.1l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0-1.1-2.7H3.4a2 2 0 1 1 0-4h.2a1.6 1.6 0 0 0 1.1-2.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 2.7-1.1V3.4a2 2 0 1 1 4 0v.2a1.6 1.6 0 0 0 2.8 1.1l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0 1.1 2.7h.3a2 2 0 1 1 0 4h-.2a1.6 1.6 0 0 0-1.5 1.1z" />
    </svg>
  ),
};

const TABS = [
  { to: '/', label: 'Today', Icon: Icon.today },
  { to: '/medicines', label: 'Medicines', Icon: Icon.medicines },
  { to: '/appointments', label: 'Doctor', Icon: Icon.appointments },
  { to: '/history', label: 'History', Icon: Icon.history },
  { to: '/analytics', label: 'Insights', Icon: Icon.insights },
  { to: '/settings', label: 'Settings', Icon: Icon.settings },
];

/**
 * The tabs this person needs.
 *
 * Someone caring for another person gets a way to reach them. Without it a
 * caregiver signed in to an app identical to a patient's, showing their own
 * empty day, with the people they look after reachable only through a link
 * buried in Settings — so the account looked broken rather than merely
 * misarranged.
 *
 * Insights is dropped for them in exchange: at six tabs the bar is already
 * full on a narrow phone, and a caregiver reaching for this app wants to know
 * whether a dose was taken, not a thirty-day adherence chart. It stays one tap
 * away on the patient's own screen.
 */
function tabsFor({ role, hasPatients }) {
  if (!hasPatients && role !== 'caregiver' && role !== 'doctor') return TABS;

  const patientsTab = { to: '/care', label: 'Patients', Icon: Icon.care };
  return [
    TABS[0],
    patientsTab,
    ...TABS.slice(1).filter((t) => t.to !== '/analytics'),
  ];
}

export default function App() {
  /*
   * Start from the last known user rather than from nothing.
   *
   * Firebase takes about a second to confirm a stored session, and the app
   * used to show a splash for that whole time before deciding what to render.
   * Since a returning user is overwhelmingly the common case, their screen is
   * drawn immediately and corrected if Firebase disagrees — which it does only
   * when the session really has ended.
   */
  const [user, setUser] = useState(() => readLastUser());
  const [loading, setLoading] = useState(() => !readLastUser());
  const [authError, setAuthError] = useState(null);
  // Set while retrying a slow server, so a cold start reads as "waking up"
  // rather than as a failed sign-in.
  const [connecting, setConnecting] = useState(null);
  // Permissions are asked once, before sign-in — see pages/Onboarding.jsx.
  const [permissionsAsked, setPermissionsAsked] = useState(() => !needsPermissionSetup());
  /*
   * When a caregiver opens a patient, every screen reads and writes that
   * patient. Restored synchronously from the session so a reload cannot leave
   * a window where a save would land on the caregiver own record instead.
   */
  const [viewing, setViewingState] = useState(() => readViewing());
  const setViewing = useCallback((next) => {
    setViewingState(next);
    writeViewing(next);
  }, []);
  // Patients this account looks after; drives the Patients tab and the default
  // screen a caregiver lands on.
  const [myPatients, setMyPatients] = useState([]);
  // A patient with nobody watching over them — see /auth/me.
  const [needsCaregiver, setNeedsCaregiver] = useState(false);
  // A patient whose reminders have nowhere to be delivered — see /auth/me.
  const [remindersOff, setRemindersOff] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  // Name/role chosen on the sign-up form, needed for the first API call only.
  const signupHints = useRef(null);
  const navigate = useNavigate();

  const refresh = useCallback(() => setRefreshKey((k) => k + 1), []);

  /*
   * Who this account looks after.
   *
   * Fetched only for caregivers and doctors, so a patient signing in pays
   * nothing for it. Someone with exactly one patient is taken straight to them
   * rather than shown their own empty day: a caregiver registering because a
   * relative named them has no medicines of their own to look at, and an app
   * offering to add some is answering a question they did not ask. With
   * several, the list is the sensible landing place and they pick.
   */
  const loadMyPatients = useCallback(async (account) => {
    if (account.role !== 'caregiver' && account.role !== 'doctor') {
      setMyPatients([]);
      return;
    }
    try {
      const { patients } = await api('/care/patients');
      setMyPatients(patients);

      // Already looking at someone — a reload restored it, so leave it alone
      // and just refresh the permissions in case the patient changed them.
      const current = readViewing();
      if (current) {
        const still = patients.find((p) => p.patientId === current.patientId);
        if (still) {
          setViewing({ patientId: still.patientId, name: still.name, canEdit: still.canEdit });
          return;
        }
      }

      if (patients.length === 1) {
        const p = patients[0];
        setViewing({ patientId: p.patientId, name: p.name, canEdit: p.canEdit });
      } else if (patients.length > 1) {
        navigate('/care');
      }
    } catch {
      // Not fatal — the Patients tab simply will not appear until the next
      // sign-in, and everything else on the account still works.
      setMyPatients([]);
    }
  }, [navigate, setViewing]);

  /* Firebase owns the session; this reacts to it. */
  useEffect(() => {
    if (!firebaseConfigured) {
      setLoading(false);
      return undefined;
    }

    return watchAuth(async (fbUser) => {
      if (!fbUser) {
        // Firebase is authoritative — if it says nobody is signed in, the
        // optimistic user from the last session has to go, along with the
        // screens cached for them.
        setUser(null);
        writeLastUser(null);
        clearCache();
        setViewing(null);
        setLoading(false);
        setConnecting(null);
        syncServiceWorker();
        return;
      }
      /*
       * Firebase has accepted the credentials, so from here on this is a
       * loading state, not a login screen. Without this the retry loop below
       * runs while the login form is still on screen — which is exactly what
       * made a slow server look like a failed password.
       *
       * A returning user is exempt: their screen is already on display from
       * the last session, and replacing it with a spinner to fetch a profile
       * that almost certainly has not changed would undo the point of drawing
       * it early.
       */
      setUser((current) => { if (!current) setLoading(true); return current; });

      try {
        /*
         * Loads the profile, creating it on first sign-in.
         *
         * Retries generously and reports progress instead of failing: Firebase
         * has already accepted the credentials at this point, so a failure here
         * is the server being slow — a free host cold-starting takes about
         * thirty seconds — not a bad password. Treating it as a login failure
         * is what made sign-in look broken until the page was reloaded.
         */
        /*
         * The profile and today's doses are fetched together rather than one
         * after the other. They are independent — both only need the token —
         * and running them in series meant the dashboard could not start
         * loading until the profile had already come back, adding a whole
         * round trip to every first sign-in.
         *
         * The doses are allowed to fail: they are an optimisation, and the
         * dashboard will fetch them itself if this misses.
         */
        const [me, today] = await Promise.all([
          api('/auth/me', {
            signupHints: signupHints.current,
            retries: 5,
            onRetry: ({ attempt, of }) => setConnecting({ attempt, of }),
          }),
          api('/doses/today', { retries: 2 }).catch(() => null),
        ]);

        const { user } = me;
        setNeedsCaregiver(Boolean(me.needsCaregiver));
        setRemindersOff(Boolean(me.remindersOff));
        signupHints.current = null;
        setConnecting(null);
        if (today) writeCache(user.id, 'today', today);
        setUser(user);
        writeLastUser(user);
        setAuthError(null);
        await syncServiceWorker();
        // Rebind this browser's push subscription to whoever just signed in,
        // so reminders work without the user ever visiting Settings.
        ensurePushRegistration();
        loadMyPatients(user);
      } catch (err) {
        setConnecting(null);
        // A 401 here means Firebase itself rejected the session, and api()
        // has already signed out. Anything else leaves the sign-in intact so
        // Retry can work without making the user type their password again.
        setAuthError(err);
        if (err.status === 401 || err.status === 403) setUser(null);
      } finally {
        setLoading(false);
      }
    });
  }, []);

  /** Re-run the profile load without disturbing the Firebase session. */
  const retryProfile = useCallback(async () => {
    setAuthError(null);
    setLoading(true);
    try {
      const { user } = await api('/auth/me', {
        retries: 5,
        onRetry: ({ attempt, of }) => setConnecting({ attempt, of }),
      });
      setConnecting(null);
      setUser(user);
      writeLastUser(user);
      await syncServiceWorker();
      ensurePushRegistration();
    } catch (err) {
      setAuthError(err);
      if (err.status === 401 || err.status === 403) setUser(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const onSignedOut = () => { setUser(null); setViewing(null); };
    window.addEventListener('medremind:signed-out', onSignedOut);
    return () => window.removeEventListener('medremind:signed-out', onSignedOut);
  }, []);

  /*
   * Keep reminders switched on without the user having to think about it.
   *
   * Push subscriptions expire on their own, a browser can drop one after an
   * update, and clearing site data wipes it — none of which the user sees. The
   * result is an app that looks fine and silently stops reminding anyone. So
   * whenever the app is brought back to the foreground, the subscription is
   * re-asserted. It is a no-op when everything is already in order, and it
   * never prompts: permission is only ever requested from a button.
   */
  useEffect(() => {
    if (!user) return undefined;

    const reassert = () => {
      if (document.visibilityState === 'visible') ensurePushRegistration();
    };
    reassert();
    document.addEventListener('visibilitychange', reassert);
    window.addEventListener('focus', reassert);
    return () => {
      document.removeEventListener('visibilitychange', reassert);
      window.removeEventListener('focus', reassert);
    };
  }, [user]);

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
      } else if (type === 'OPEN_PATH' || type === 'OPEN_DOSE') {
        // Tapping a reminder lands on the screen it is about.
        navigate(event.data.path ?? '/');
        refresh();
      }
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onMessage);
  }, [navigate, refresh]);

  async function handleSignOut() {
    await signOut().catch(() => {});
    writeLastUser(null);
    clearCache();
    setUser(null);
    setViewing(null);
    navigate('/');
  }

  if (loading) {
    return (
      <div className="splash">
        <div className="splash-mark" aria-hidden="true" />
        {connecting ? (
          <>
            <p>Waking up the server…</p>
            <p className="hint">
              This can take up to a minute the first time. Attempt {connecting.attempt} of {connecting.of}.
            </p>
          </>
        ) : (
          <p>Loading MedRemind…</p>
        )}
      </div>
    );
  }

  /*
   * Signed in with Firebase, but the profile could not be loaded. The session
   * is intact, so offer a retry rather than the login form — asking someone to
   * type their password again because a server was slow is both confusing and
   * useless.
   */
  if (!user && authError && authError.status !== 401 && authError.status !== 403) {
    return (
      <div className="splash">
        <div className="splash-mark" aria-hidden="true" />
        <h1>Almost there</h1>
        <div className="auth-error-banner">
          <ErrorBox error={authError} />
          <button type="button" className="primary" onClick={retryProfile}>Try again</button>
          <button type="button" className="ghost small" onClick={handleSignOut}>Sign out</button>
        </div>
      </div>
    );
  }

  /*
   * Permissions come before sign-in. They belong to the device rather than the
   * account, and someone who reaches the dashboard without them has an app
   * that silently never reminds them of anything.
   */
  if (!user && !permissionsAsked) {
    return <Onboarding onDone={() => setPermissionsAsked(true)} />;
  }

  if (!user) {
    return (
      <>
        {authError && (
          <div className="auth-error-banner">
            <ErrorBox error={authError} />
          </div>
        )}
        <Auth onSignedIn={(hints) => { signupHints.current = hints; }} />
      </>
    );
  }

  const isAdmin = user.role === 'admin';

  return (
    <PatientContext.Provider
      value={{ user, viewing, setViewing, refreshKey, refresh, needsCaregiver, setNeedsCaregiver, remindersOff, setRemindersOff }}
    >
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
          <Suspense fallback={<Loading label="Loading…" />}>
          <Routes>
            <Route path="/" element={<Dashboard />} />
            <Route path="/medicines" element={<Medicines />} />
            <Route path="/medicines/new" element={<MedicineForm />} />
            <Route path="/medicines/:id" element={<MedicineForm />} />
            <Route path="/scan" element={<Scan />} />
            <Route path="/appointments" element={<Appointments />} />
            <Route path="/history" element={<History />} />
            <Route path="/analytics" element={<Analytics />} />
            <Route path="/care" element={<Care />} />
            <Route path="/admin" element={isAdmin ? <Admin /> : <Navigate to="/" replace />} />
            <Route path="/settings" element={<Settings onSignOut={handleSignOut} />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
          </Suspense>
        </main>

        <nav className="tabbar">
          {/*
            * The same nav serves both layouts: a bottom bar on a phone, a
            * sidebar on a desktop. One set of markup, restyled — so there is
            * no breakpoint at which the two can drift apart, and resizing a
            * window never lands between two designs.
            */}
          <div className="nav-brand" aria-hidden="true">
            <span className="nav-mark" />
            <span className="nav-wordmark">MedRemind</span>
          </div>

          {tabsFor({ role: user.role, hasPatients: myPatients.length > 0 }).map((tab) => (
            <NavLink
              key={tab.to}
              to={tab.to}
              end={tab.to === '/'}
              className={({ isActive }) => (isActive ? 'tab active' : 'tab')}
            >
              <span className="tab-icon" aria-hidden="true"><tab.Icon /></span>
              <span className="tab-label">{tab.label}</span>
            </NavLink>
          ))}
        </nav>
      </div>
    </PatientContext.Provider>
  );
}
