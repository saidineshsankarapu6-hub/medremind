import { useEffect, useState } from 'react';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../api.js';
import { usePatient } from '../patient.js';
import { Card, ErrorBox, Loading } from '../components/Ui.jsx';
import { PhotoField } from '../components/PhotoField.jsx';

const FORMS = ['tablet', 'capsule', 'syrup', 'injection', 'drops', 'inhaler', 'cream', 'other'];
// Kept in step with MIN_STOCK in server/src/lib/stock.js, which is authoritative.
const MIN_STOCK = 4;
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const ALL_DAYS = 127;

// Common regimens, so the usual case is one tap rather than five fields.
const PRESETS = [
  { label: 'Once a day', times: ['09:00'] },
  { label: 'Twice a day', times: ['09:00', '21:00'] },
  { label: '3 times a day', times: ['08:00', '14:00', '20:00'] },
  { label: '4 times a day', times: ['08:00', '12:00', '16:00', '20:00'] },
];

const blank = () => ({
  name: '', dosage: '', form: 'tablet', instructions: '',
  startDate: new Date().toISOString().slice(0, 10),
  endDate: '', stockCount: '', refillThreshold: 5,
  photoToken: null, appearance: null, photoFile: null,
  schedules: [{ time: '09:00', daysMask: ALL_DAYS, quantity: 1 }],
});

export default function MedicineForm() {
  const { id } = useParams();
  const { state } = useLocation();
  const { patientId: viewedPatient, refresh, viewing, displayName } = usePatient();
  const [search] = useSearchParams();

  /*
   * Whose record this medicine belongs to.
   *
   * A caregiver looking at their own list adds to their own record, not their
   * patient's — the Add button carries ?mine=1 to say so. Without it a
   * caregiver adding their own tablet would file it against the person they
   * happen to be watching, and neither of them would notice until a reminder
   * arrived for the wrong one.
   */
  const forSelf = search.get('mine') === '1';
  const patientId = forSelf ? undefined : viewedPatient;
  const navigate = useNavigate();

  const [form, setForm] = useState(() => (state?.prefill ? { ...blank(), ...state.prefill } : blank()));
  const [loading, setLoading] = useState(Boolean(id));
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!id) return;
    api(`/medicines/${id}`, { patientId })
      .then(({ medicine }) => {
        setForm({
          name: medicine.name,
          dosage: medicine.dosage ?? '',
          form: medicine.form ?? 'tablet',
          instructions: medicine.instructions ?? '',
          startDate: medicine.startDate,
          endDate: medicine.endDate ?? '',
          stockCount: medicine.stockCount ?? '',
          refillThreshold: medicine.refillThreshold ?? 5,
          photoToken: medicine.photoToken ?? null,
          appearance: medicine.appearance ?? null,
          schedules: medicine.schedules.map((s) => ({ time: s.time, daysMask: s.daysMask, quantity: s.quantity })),
        });
      })
      .catch(setError)
      .finally(() => setLoading(false));
  }, [id, patientId]);

  function set(field, value) {
    setForm((f) => ({ ...f, [field]: value }));
  }

  function setSchedule(index, patch) {
    setForm((f) => ({
      ...f,
      schedules: f.schedules.map((s, i) => (i === index ? { ...s, ...patch } : s)),
    }));
  }

  function applyPreset(times) {
    setForm((f) => ({
      ...f,
      schedules: times.map((time) => ({ time, daysMask: ALL_DAYS, quantity: 1 })),
    }));
  }

  function toggleDay(index, day) {
    const current = form.schedules[index].daysMask;
    const next = current ^ (1 << day);
    if (next === 0) return; // a reminder on no days would never fire
    setSchedule(index, { daysMask: next });
  }

  async function submit(e) {
    e.preventDefault();
    setError(null);

    const times = form.schedules.map((s) => s.time);
    if (new Set(times).size !== times.length) {
      setError('Two reminders are set to the same time. Remove one or change it.');
      return;
    }

    if (form.stockCount === '') {
      setError('Enter how many units you have. It is what lets MedRemind warn you before they run out.');
      return;
    }
    if (Number(form.stockCount) < MIN_STOCK) {
      setError(`Enter at least ${MIN_STOCK} units. Fewer than that and it is already time to see your doctor.`);
      return;
    }

    setBusy(true);
    try {
      const body = {
        name: form.name,
        dosage: form.dosage || null,
        form: form.form,
        instructions: form.instructions || null,
        startDate: form.startDate,
        endDate: form.endDate || null,
        stockCount: form.stockCount === '' ? null : Number(form.stockCount),
        refillThreshold: Number(form.refillThreshold) || 5,
        schedules: form.schedules,
      };
      let medicineId = id;
      if (id) {
        await api(`/medicines/${id}`, { method: 'PUT', patientId, body: { ...body, active: true } });
      } else {
        const created = await api('/medicines', { method: 'POST', patientId, body });
        medicineId = created.medicine.id;
      }

      /*
       * A photo chosen before the medicine existed. It could not be uploaded
       * then, because the server keys photos by medicine id — so it waited
       * here and goes up now.
       *
       * A failure is not fatal to the save: the medicine and its schedule are
       * the point, and losing the whole entry over a picture would be a poor
       * trade. It can be added again from Edit.
       */
      if (form.photoFile && medicineId) {
        const photo = new FormData();
        photo.append('photo', form.photoFile, 'medicine.jpg');
        await api(`/medicines/${medicineId}/photo`, {
          method: 'POST', raw: true, body: photo, patientId,
        }).catch(() => {});
      }
      refresh();
      navigate('/medicines');
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  }

  if (loading) return <Loading label="Loading medicine…" />;

  return (
    <form onSubmit={submit}>
      <header className="page-head">
        <h1>{id ? 'Edit medicine' : 'New medicine'}</h1>
        {viewing && !id && (
          <p className="muted">
            {forSelf
              ? 'Adding to your own medicines.'
              : `Adding to ${displayName.split(' ')[0]}'s medicines.`}
          </p>
        )}
      </header>

      <ErrorBox error={error} />

      <Card>
        <label>
          Medicine name
          <input value={form.name} onChange={(e) => set('name', e.target.value)} required placeholder="Metformin" autoFocus={!id} />
        </label>

        <div className="field-row">
          <label>
            Dose
            {/* A low strength as the example: plenty of common medicines start
                at 10 mg or less, and a "500 mg" hint makes those look wrong. */}
            <input value={form.dosage} onChange={(e) => set('dosage', e.target.value)} placeholder="10 mg" />
          </label>
          <label>
            Form
            <select value={form.form} onChange={(e) => set('form', e.target.value)}>
              {FORMS.map((f) => <option key={f} value={f}>{f}</option>)}
            </select>
          </label>
        </div>

        <label>
          Instructions
          <input value={form.instructions} onChange={(e) => set('instructions', e.target.value)} placeholder="After food" />
        </label>
      </Card>

      <Card>
        <h3>Reminder times</h3>
        <div className="preset-row">
          {PRESETS.map((p) => (
            <button key={p.label} type="button" className="chip" onClick={() => applyPreset(p.times)}>
              {p.label}
            </button>
          ))}
        </div>

        {form.schedules.map((s, i) => (
          <div key={i} className="schedule-editor">
            <div className="field-row">
              <label>
                Time
                <input type="time" value={s.time} onChange={(e) => setSchedule(i, { time: e.target.value })} required />
              </label>
              <label>
                Units per dose
                <input
                  type="number" min="0.5" step="0.5" value={s.quantity}
                  onChange={(e) => setSchedule(i, { quantity: Number(e.target.value) || 1 })}
                />
              </label>
              {form.schedules.length > 1 && (
                <button
                  type="button" className="ghost small danger remove-time"
                  onClick={() => setForm((f) => ({ ...f, schedules: f.schedules.filter((_, j) => j !== i) }))}
                >
                  Remove
                </button>
              )}
            </div>

            <div className="day-picker">
              {DAYS.map((label, day) => (
                <button
                  key={day} type="button"
                  className={s.daysMask & (1 << day) ? 'day on' : 'day'}
                  aria-pressed={Boolean(s.daysMask & (1 << day))}
                  onClick={() => toggleDay(i, day)}
                >
                  {label[0]}
                </button>
              ))}
              {s.daysMask === ALL_DAYS && <span className="muted daily-note">Every day</span>}
            </div>
          </div>
        ))}

        <button
          type="button" className="ghost"
          onClick={() => setForm((f) => ({
            ...f,
            schedules: [...f.schedules, { time: nextFreeTime(f.schedules), daysMask: ALL_DAYS, quantity: 1 }],
          }))}
        >
          + Add another time
        </button>
      </Card>

      <Card>
        <h3>Course</h3>
        <div className="field-row">
          <label>
            Start date
            <input type="date" value={form.startDate} onChange={(e) => set('startDate', e.target.value)} required />
          </label>
          <label>
            End date <span className="muted">(optional)</span>
            <input type="date" value={form.endDate} min={form.startDate} onChange={(e) => set('endDate', e.target.value)} />
          </label>
        </div>

        {/*
          * Always asked, never optional. This number is the only thing that
          * lets the app work out when the supply ends, and so the only thing
          * that can tell someone to see their doctor before it does.
          */}
        <div className="field-row align-end">
          <label>
            How many do you have now?
            <input
              type="number" min={MIN_STOCK} step="1" required
              value={form.stockCount}
              onChange={(e) => set('stockCount', e.target.value)}
              placeholder="30"
              // The browser's own "Please fill out this field" gives no reason
              // to bother, and this field looks skippable. Say what it buys.
              onInvalid={(e) => e.target.setCustomValidity(
                `Enter how many you have (at least ${MIN_STOCK}), so MedRemind can tell you to see your doctor before they run out.`,
              )}
              onInput={(e) => e.target.setCustomValidity('')}
            />
          </label>
          <label>
            Warn me at
            <input type="number" min="1" step="1" value={form.refillThreshold} onChange={(e) => set('refillThreshold', e.target.value)} />
          </label>
        </div>
        <p className="hint">
          Counting what is left is how MedRemind knows when to tell you to book
          a repeat prescription — about a week before you run out.
        </p>
      </Card>

      {/*
        * A photograph of the tablet, or of its strip.
        *
        * The point of the whole feature: somebody who cannot read the name on
        * a packet can still match a picture of it. Their own photo is the only
        * image in this app that is certainly of their medicine, so it is asked
        * for first and everything else is a fallback.
        */}
      <Card>
        <h3>What it looks like</h3>
        <p className="muted">
          A photo of the tablet, or of the strip it comes in. It is shown with
          the reminder, so it can be recognised without reading the name.
        </p>
        <PhotoField
          medicineId={id}
          patientId={patientId}
          photoToken={form.photoToken}
          appearance={form.appearance}
          name={form.name}
          onChange={(next) => setForm((f) => ({ ...f, ...next }))}
        />
      </Card>

      <div className="form-actions">
        <button type="button" className="ghost" onClick={() => navigate(-1)}>Cancel</button>
        <button type="submit" className="primary" disabled={busy}>
          {busy ? 'Saving…' : id ? 'Save changes' : 'Add medicine'}
        </button>
      </div>
    </form>
  );
}

/** Suggest a time that isn't already used, so adding a row never collides. */
function nextFreeTime(schedules) {
  const used = new Set(schedules.map((s) => s.time));
  for (const candidate of ['09:00', '13:00', '18:00', '21:00', '07:00', '15:00', '23:00']) {
    if (!used.has(candidate)) return candidate;
  }
  for (let h = 0; h < 24; h++) {
    const t = `${String(h).padStart(2, '0')}:30`;
    if (!used.has(t)) return t;
  }
  return '12:00';
}
