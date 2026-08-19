import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, disablePush, enablePush, pushStatus } from '../api.js';
import {
  RATE_RANGE, setVoiceEnabled, setVoiceRate, speak, voiceEnabled, voiceRate, voiceSupported,
} from '../voice.js';
import { usePatient } from '../patient.js';
import { Card, ErrorBox } from '../components/Ui.jsx';

export default function Settings({ onSignOut }) {
  const { user } = usePatient();
  const [push, setPush] = useState(null);
  const [voice, setVoice] = useState(voiceEnabled());
  const [rate, setRate] = useState(voiceRate());
  const [features, setFeatures] = useState(null);
  const [error, setError] = useState(null);
  const [note, setNote] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    pushStatus().then(setPush).catch(() => setPush({ supported: false, subscribed: false }));
    api('/health').then((h) => setFeatures(h.features)).catch(() => {});
  }, []);

  async function togglePush() {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      if (push?.subscribed) {
        await disablePush();
        setNote('Reminders turned off on this device.');
      } else {
        await enablePush();
        setNote('Reminders are on. Send a test to check it works.');
      }
      setPush(await pushStatus());
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  async function testPush() {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      await api('/push/test', { method: 'POST' });
      setNote('Test sent — you should see a notification within a few seconds.');
    } catch (err) {
      // The server has no device for us. Usually the browser kept a
      // subscription the server forgot; re-register and try once more rather
      // than making the user work out what to do.
      if (err.status === 400) {
        try {
          await enablePush();
          await api('/push/test', { method: 'POST' });
          setPush(await pushStatus());
          setNote('Reconnected this device — test sent.');
          return;
        } catch (retryErr) {
          setError(retryErr);
          return;
        }
      }
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  async function toggleVoice() {
    const next = !voice;
    setVoice(next);
    setVoiceEnabled(next);
    try {
      await api('/auth/me', { method: 'PATCH', body: { voiceEnabled: next } });
    } catch {
      // Local preference still applies even if the sync fails.
    }
    if (next) speak('Voice reminders are on. I will read your medicines out loud.', { force: true });
  }

  return (
    <>
      <header className="page-head">
        <h1>Settings</h1>
      </header>

      <ErrorBox error={error} />
      {note && <div className="alert info">{note}</div>}

      <Card>
        <h3>{user.name}</h3>
        <p className="muted">{user.email} · {user.role}</p>
        <p className="muted">Reminders use your timezone: {user.timezone}</p>
      </Card>

      <Card>
        <div className="setting-row">
          <div>
            <h3>Reminder notifications</h3>
            <p className="muted">
              {push?.supported === false
                ? 'This browser cannot show push notifications. On an iPhone, add MedRemind to your Home Screen first.'
                : push?.subscribed
                  ? 'On for this device. Reminders arrive even when the app is closed.'
                  : 'Off. Turn on to be reminded when a dose is due.'}
            </p>
          </div>
          <button
            type="button" className={push?.subscribed ? 'ghost' : 'primary'}
            disabled={busy || push?.supported === false} onClick={togglePush}
          >
            {push?.subscribed ? 'Turn off' : 'Turn on'}
          </button>
        </div>
        {push?.subscribed && (
          <button type="button" className="ghost small" disabled={busy} onClick={testPush}>
            Send a test notification
          </button>
        )}
        {features && !features.push && (
          <p className="hint">The server has no VAPID keys set, so reminders cannot be delivered yet.</p>
        )}
      </Card>

      <Card>
        <div className="setting-row">
          <div>
            <h3>Voice reminders</h3>
            <p className="muted">
              {voiceSupported()
                ? 'Reads the medicine name out loud when a dose is due and the app is open.'
                : 'This browser has no speech support.'}
            </p>
          </div>
          <button type="button" className={voice ? 'ghost' : 'primary'} disabled={!voiceSupported()} onClick={toggleVoice}>
            {voice ? 'Turn off' : 'Turn on'}
          </button>
        </div>

        {/*
          * Speed is adjustable because "clear enough" is not the same for
          * everyone, and the only way to judge it is to hear it. The button
          * speaks a real reminder at whatever the slider currently says.
          */}
        {voice && voiceSupported() && (
          <div className="voice-speed">
            <label htmlFor="voice-rate">
              Speaking speed
              <input
                id="voice-rate" type="range"
                min={RATE_RANGE.min} max={RATE_RANGE.max} step={RATE_RANGE.step}
                value={rate}
                onChange={(e) => setRate(setVoiceRate(e.target.value))}
              />
            </label>
            <div className="voice-speed-scale" aria-hidden="true">
              <span>Slower and clearer</span>
              <span>Faster</span>
            </div>
            <button
              type="button" className="ghost small"
              onClick={() => speak(
                'It is time to take your Metformin. The dose is 500 milligrams. Take it after food. That is Metformin.',
                { force: true },
              )}
            >
              Hear it
            </button>
          </div>
        )}
      </Card>

      <Card>
        <div className="setting-row">
          <div>
            <h3>Care circle</h3>
            <p className="muted">Share your record with family, a carer or a doctor, and set emergency contacts.</p>
          </div>
          <Link className="ghost button" to="/care">Manage</Link>
        </div>
      </Card>

      {user.role === 'admin' && (
        <Card>
          <div className="setting-row">
            <div>
              <h3>Administration</h3>
              <p className="muted">Manage accounts and roles, and see adherence across all patients.</p>
            </div>
            <Link className="ghost button" to="/admin">Open</Link>
          </div>
        </Card>
      )}

      {features && (
        <Card>
          <h3>What is switched on</h3>
          <ul className="feature-list">
            <li className={features.push ? 'on' : 'off'}>Push reminders {features.push ? '' : '— add VAPID keys'}</li>
            <li className={features.aiPrescription ? 'on' : 'off'}>
              Prescription scanning {features.aiPrescription ? `(${features.aiProvider})` : '— add GROQ_API_KEY'}
            </li>
            <li className={features.email ? 'on' : 'off'}>
              Emergency contact emails {features.email ? '' : '— add SMTP settings'}
            </li>
            {/*
              * Caregiver alerts are listed as always on because they are: they
              * go by push, which needs nothing configured. Only the email to
              * an emergency contact depends on SMTP.
              */}
            <li className="on">Missed-dose alerts to your caregiver</li>
          </ul>
        </Card>
      )}

      <button type="button" className="ghost danger full" onClick={onSignOut}>Sign out</button>

      <p className="hint">
        MedRemind helps you keep track of medicines you have already been prescribed.
        It does not give medical advice — always follow your doctor and pharmacist.
      </p>
    </>
  );
}
