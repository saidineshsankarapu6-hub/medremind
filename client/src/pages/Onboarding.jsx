import { useEffect, useState } from 'react';
import { enablePushLocally } from '../api.js';
import {
  canInstall, isInstalled, onInstallStateChange, promptInstall, pushBlocker,
} from '../install.js';
import { setVoiceEnabled, speak, voiceSupported } from '../voice.js';
import { Card, ErrorBox } from '../components/Ui.jsx';

/*
 * Permission setup, run once when the app is first opened — before sign-in.
 *
 * Notification permission belongs to the origin rather than to an account, so
 * it can be granted before there is a user, and the resulting subscription is
 * bound to whoever signs in afterwards. Asking here rather than later matters
 * because reminders are the entire product: someone who reaches the dashboard
 * without them has an app that silently does nothing.
 *
 * On an installed app this is the platform's own permission dialog — Android
 * 13+ shows the system POST_NOTIFICATIONS prompt — so this is the app-level
 * ask, not a browser bar.
 *
 * What it deliberately does not do is fire that prompt on load. An unexplained
 * prompt gets denied, and a denied notification permission is close to
 * permanent: the browser stops asking, and the user has to find it in site
 * settings to undo it. So the reason comes first and the prompt only follows a
 * real button press.
 */

const DONE_KEY = 'medremind.permissions.asked';

export function needsPermissionSetup() {
  if (typeof window === 'undefined' || typeof Notification === 'undefined') return false;
  if (Notification.permission === 'granted') return false;
  return localStorage.getItem(DONE_KEY) !== 'yes';
}

function markAsked() {
  localStorage.setItem(DONE_KEY, 'yes');
}

export default function Onboarding({ onDone }) {
  const [blocker, setBlocker] = useState(pushBlocker());
  const [installable, setInstallable] = useState(canInstall());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [granted, setGranted] = useState(false);

  useEffect(() => onInstallStateChange(() => {
    setInstallable(canInstall());
    setBlocker(pushBlocker());
  }), []);

  async function allow() {
    setBusy(true);
    setError(null);
    try {
      await enablePushLocally();
      setGranted(true);
      // Doubles as a check that speech actually works on this device.
      if (voiceSupported()) {
        setVoiceEnabled(true);
        speak('Reminders are on.', { force: true });
      }
      markAsked();
      setTimeout(onDone, 1000);
    } catch (err) {
      setError(err);
      setBlocker(pushBlocker());
      setBusy(false);
    }
  }

  function skip() {
    markAsked();
    onDone();
  }

  async function install() {
    const accepted = await promptInstall();
    if (accepted) setBlocker(pushBlocker());
  }

  if (granted) {
    return (
      <div className="onboard">
        <div className="onboard-inner">
          <div className="onboard-tick" aria-hidden="true"><Tick size={34} /></div>
          <h1>Reminders are on</h1>
          <p className="muted">You will be alerted when each dose is due.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="onboard">
      <div className="onboard-inner">
        <div className="splash-mark" aria-hidden="true" />
        <h1>Welcome to MedRemind</h1>
        <p className="onboard-lead">
          Before you sign in, the app needs permission to notify you. Without it
          there is no way to tell you a dose is due — which is the whole point.
        </p>

        <ErrorBox error={error} />

        {blocker === 'ios-not-installed' ? (
          <Card className="onboard-card">
            <h3>Add MedRemind to your Home Screen first</h3>
            <p className="muted">
              iPhone and iPad only allow reminders from an installed app, never from
              a Safari tab. It takes a few seconds:
            </p>
            <ol className="onboard-steps">
              <li>Tap <strong>Share</strong> at the bottom of Safari</li>
              <li>Scroll down and tap <strong>Add to Home Screen</strong></li>
              <li>Tap <strong>Add</strong></li>
              <li>Open MedRemind from the new icon</li>
            </ol>
            <button type="button" className="ghost" onClick={skip}>Continue without reminders</button>
          </Card>
        ) : blocker === 'denied' ? (
          <Card className="onboard-card">
            <h3>Notifications are blocked</h3>
            <p className="muted">
              This device has been told not to allow notifications for MedRemind.
              Only you can undo that:
            </p>
            <ol className="onboard-steps">
              <li>Open the <strong>padlock</strong> beside the address bar — or the app's entry in your device settings</li>
              <li>Find <strong>Notifications</strong></li>
              <li>Set it to <strong>Allow</strong></li>
              <li>Reopen MedRemind</li>
            </ol>
            <button type="button" className="ghost" onClick={skip}>Continue without reminders</button>
          </Card>
        ) : blocker === 'unsupported' ? (
          <Card className="onboard-card">
            <h3>This browser cannot show reminders</h3>
            <p className="muted">
              Everything else works and you can still mark doses by hand. For
              reminders, open MedRemind in Chrome, Edge or Safari.
            </p>
            <button type="button" className="primary" onClick={skip}>Continue</button>
          </Card>
        ) : (
          <>
            <Card className="onboard-card">
              {/*
                * Each line is one icon plus one span, deliberately. The row is
                * a two-column grid, so any loose text node or <strong> would
                * become a grid cell of its own and break the sentence apart.
                */}
              <ul className="onboard-benefits">
                <li><Tick /><span>An alert at each dose, even with the app closed</span></li>
                <li><Tick /><span><strong>Taken</strong> and <strong>Skip</strong> on the notification itself</span></li>
                <li><Tick /><span>A follow-up nudge if a dose goes unanswered</span></li>
                <li><Tick /><span>A warning before a medicine runs out</span></li>
              </ul>
              <button type="button" className="primary full" disabled={busy} onClick={allow}>
                {busy ? 'Setting up…' : 'Allow notifications'}
              </button>
              <p className="hint">
                Your device will ask you to confirm. Nothing is shared with anyone.
              </p>
            </Card>

            {installable && !isInstalled() && (
              <Card className="onboard-card">
                <h3>Install the app</h3>
                <p className="muted">
                  Add MedRemind to your home screen so it opens like any other app
                  and reminders are more reliable.
                </p>
                <button type="button" className="ghost" onClick={install}>Install MedRemind</button>
              </Card>
            )}

            <button type="button" className="linklike" onClick={skip}>
              Skip for now
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function Tick({ size = 15 }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor"
      strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 12.5 9.5 18 20 6.5" />
    </svg>
  );
}
