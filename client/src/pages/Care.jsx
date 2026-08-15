import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api.js';
import { usePatient } from '../patient.js';
import { Card, Empty, ErrorBox, Loading } from '../components/Ui.jsx';

export default function Care() {
  const { user, setViewing, refresh, setNeedsCaregiver } = usePatient();
  const navigate = useNavigate();

  const [patients, setPatients] = useState(null);
  const [caregivers, setCaregivers] = useState(null);
  const [contacts, setContacts] = useState(null);
  const [invites, setInvites] = useState([]);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [p, c, e, i] = await Promise.all([
        api('/care/patients'),
        api('/care/caregivers'),
        api('/care/contacts'),
        api('/care/invites'),
      ]);
      setPatients(p.patients);
      setCaregivers(c.caregivers);
      setContacts(e.contacts);
      setInvites(i.invites);
    } catch (err) {
      setError(err);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  function openPatient(p) {
    setViewing({ patientId: p.patientId, name: p.name, canEdit: p.canEdit });
    refresh();
    navigate('/');
  }

  async function withdraw(invite) {
    if (!confirm(`Withdraw the invitation to ${invite.caregiverEmail}?`)) return;
    try {
      await api(`/care/invites/${invite.id}`, { method: 'DELETE' });
      await load();
    } catch (err) {
      setError(err);
    }
  }

  async function revoke(id, what) {
    if (!confirm(`Remove access for ${what}?`)) return;
    try {
      await api(`/care/link/${id}`, { method: 'DELETE' });
      await load();
    } catch (err) {
      setError(err);
    }
  }

  if (error && !patients) return <ErrorBox error={error} onRetry={load} />;
  if (!patients) return <Loading label="Loading care circle…" />;

  return (
    <>
      <header className="page-head">
        <h1>Care circle</h1>
      </header>

      <ErrorBox error={error} />

      {patients.length > 0 && (
        <>
          <h2 className="section-title">People I look after</h2>
          {patients.map((p) => (
            <Card key={p.id} className="patient-row">
              <div>
                <h3>{p.name}</h3>
                <p className="muted">
                  {p.relation} · {p.canEdit ? 'can edit' : 'view only'}
                </p>
                <p className="muted">
                  Today: {p.today.taken}/{p.today.total} taken
                  {p.today.missed > 0 && <span className="warn"> · {p.today.missed} missed</span>}
                </p>
              </div>
              <div className="row-actions">
                <button type="button" className="primary small" onClick={() => openPatient(p)}>Open</button>
                <button type="button" className="ghost small danger" onClick={() => revoke(p.id, p.name)}>Leave</button>
              </div>
            </Card>
          ))}
        </>
      )}

      <h2 className="section-title">Who can see my record</h2>
      <GrantForm onDone={() => { setNeedsCaregiver(false); load(); }} />

      {/*
        * Invitations waiting on someone to register. Shown beside real access
        * so the difference is visible: an invited caregiver is not watching
        * anything yet, and a patient who assumed otherwise would be relying on
        * a person who cannot see them.
        */}
      {invites.map((i) => (
        <Card key={i.id} className="patient-row pending-invite">
          <div>
            <h3>{i.caregiverEmail}</h3>
            <p className="muted">
              Invited as {i.relation} · waiting for them to create an account
            </p>
            <p className="hint">
              They will see your record automatically once they register with this email.
            </p>
          </div>
          <button type="button" className="ghost small danger" onClick={() => withdraw(i)}>
            Withdraw
          </button>
        </Card>
      ))}

      {caregivers.length === 0 && invites.length === 0 ? (
        <Empty title="Nobody else has access" hint="Share your record with a family member, carer or doctor using the form above." />
      ) : (
        caregivers.map((c) => (
          <Card key={c.id} className="patient-row">
            <div>
              <h3>{c.name}</h3>
              <p className="muted">
                {c.email} · {c.relation} · {c.canEdit ? 'can add and edit medicines' : 'view only'}
                {c.alertOnMiss && ' · alerted on missed doses'}
              </p>
            </div>
            <button type="button" className="ghost small danger" onClick={() => revoke(c.id, c.name)}>Revoke</button>
          </Card>
        ))
      )}

      <h2 className="section-title">Emergency contacts</h2>
      <p className="muted section-note">
        Alerted by email if you miss several doses in a row. They do not need a MedRemind account.
      </p>
      <ContactForm onDone={load} />

      {contacts.map((c) => (
        <Card key={c.id} className="patient-row">
          <div>
            <h3>{c.name}</h3>
            <p className="muted">
              {c.email} · emailed after {c.notifyAfterMissed} missed dose{c.notifyAfterMissed > 1 ? 's' : ''}
            </p>
          </div>
          <button
            type="button" className="ghost small danger"
            onClick={async () => {
              if (!confirm(`Remove ${c.name}?`)) return;
              await api(`/care/contacts/${c.id}`, { method: 'DELETE' });
              load();
            }}
          >
            Remove
          </button>
        </Card>
      ))}
    </>
  );
}

function GrantForm({ onDone }) {
  const [form, setForm] = useState({ email: '', relation: 'caregiver', canEdit: false, alertOnMiss: true });
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [ok, setOk] = useState(null);

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setOk(null);
    try {
      const res = await api('/care/grant', { method: 'POST', body: form });
      /*
       * Two outcomes now: an account that already exists is linked at once, and
       * one that does not is invited and linked when they register. Reading
       * res.caregiver.name unconditionally threw on the second — the invitation
       * had been saved, but the form reported a crash.
       */
      setOk(res.pending
        ? `${res.caregiverEmail} will see your record as soon as they create an account.`
        : `${res.caregiver.name} can now see your record.`);
      setForm((f) => ({ ...f, email: '' }));
      onDone();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <form onSubmit={submit}>
        <ErrorBox error={error} />
        {ok && <div className="alert info">{ok}</div>}
        <label>
          Their email address
          <input
            type="email" required value={form.email} placeholder="carer@example.com"
            onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))}
          />
        </label>
        <div className="field-row">
          <label>
            Relationship
            <select value={form.relation} onChange={(e) => setForm((f) => ({ ...f, relation: e.target.value }))}>
              <option value="caregiver">Caregiver</option>
              <option value="family">Family</option>
              <option value="doctor">Doctor</option>
            </select>
          </label>
        </div>
        <label className="checkbox">
          <input type="checkbox" checked={form.canEdit} onChange={(e) => setForm((f) => ({ ...f, canEdit: e.target.checked }))} />
          Let them add and edit my medicines
        </label>
        <label className="checkbox">
          <input type="checkbox" checked={form.alertOnMiss} onChange={(e) => setForm((f) => ({ ...f, alertOnMiss: e.target.checked }))} />
          Email them if I miss doses
        </label>
        <button type="submit" className="primary" disabled={busy}>{busy ? 'Sharing…' : 'Share my record'}</button>
        <p className="hint">They need a MedRemind account with this email address first.</p>
      </form>
    </Card>
  );
}

const blankContact = { name: '', email: '', notifyAfterMissed: '' };

function ContactForm({ onDone }) {
  // Nothing pre-chosen: how many missed doses justify telling someone else is
  // the patient's call, and a number sitting in the box already reads as
  // settled rather than asked.
  const [form, setForm] = useState(blankContact);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api('/care/contacts', {
        method: 'POST',
        body: {
          name: form.name,
          email: form.email,
          notifyAfterMissed: Number(form.notifyAfterMissed),
        },
      });
      setForm(blankContact);
      onDone();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <form onSubmit={submit}>
        <ErrorBox error={error} />
        <div className="field-row">
          <label>
            Name
            <input required value={form.name} placeholder="Ravi (son)" onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />
          </label>
          <label>
            Alert after
            <select
              required value={form.notifyAfterMissed}
              onChange={(e) => setForm((f) => ({ ...f, notifyAfterMissed: e.target.value }))}
            >
              <option value="" disabled>Choose…</option>
              {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => (
                <option key={n} value={n}>{n} missed dose{n > 1 ? 's' : ''}</option>
              ))}
            </select>
          </label>
        </div>
        {/* Email only. Text messages needed a paid account, which is the wrong
            place to put the one feature meant to raise the alarm. */}
        <label>
          Email
          <input
            type="email" required value={form.email} placeholder="ravi@example.com"
            onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))}
          />
        </label>
        <button type="submit" className="primary" disabled={busy}>{busy ? 'Adding…' : 'Add contact'}</button>
      </form>
    </Card>
  );
}
